/**
 * Layout — HIKU app shell tests (integration lane rewrite).
 *
 * Covers:
 *   - Landmarks (aside, nav, main) + skip link (WCAG 2.4.1)
 *   - Brand: the HIKU logo
 *   - Navigation: Workspace (Dashboard/Candidates/Agents) + admin-only
 *     Ashby Live Jobs (directly above) and Mission Control under
 *     Operations
 *   - Role gating: non-admins never see either Mission Control
 *   - API health status display (online / maintenance / offline)
 *   - A calling halt: said to admins and interviewers, never read for a viewer;
 *     read from /api/phone/halt-state, or /api/phone/health on an API without it (M045)
 *   - Auth state: user email + role chip + sign-out
 *   - Mobile drawer: toggle aria-expanded/controls, inert when closed,
 *     backdrop, Escape close + focus return, close on nav, scroll lock
 *   - axe structural compliance
 */

import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { Link, MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Layout, pageTitleFor } from './Layout';
import { resetPhoneHaltReadForTests } from '../lib/phone-halt-read';
import { readBotKnowledgeOverview, resetBotKnowledgeArmedCache } from '../lib/bot-knowledge';
import type { MeResponse } from '../types';

const mockListR1Queue = vi.hoisted(() => vi.fn());
// M057: the Bot knowledge sidebar read (admins only). `{armed: false}` unless a test arms it.
const getBotKnowledgeOverview = vi.hoisted(() => vi.fn());
const { getPhoneHealth, getPhoneHaltState } = vi.hoisted(() => ({ getPhoneHealth: vi.fn(), getPhoneHaltState: vi.fn() }));

vi.mock('../api', () => ({
  api: {
    status: () =>
      Promise.resolve({ status: 'ok', maintenance: null, updated_at: '2026-01-01T00:00:00.000Z' }),
    listR1Queue: (...args: unknown[]) => mockListR1Queue(...args),
    getBotKnowledgeOverview: (...args: unknown[]) => getBotKnowledgeOverview(...args),
    getPhoneHealth: (...args: unknown[]) => getPhoneHealth(...args),
    getPhoneHaltState: (...args: unknown[]) => getPhoneHaltState(...args),
    // 0232 (spec A4): below the 70% line, so no admin render here shows a usage line.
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

type MockAuth = {
  user: { id: string; email: string } | null;
  signOut: ReturnType<typeof vi.fn>;
  isAuthenticated: boolean;
  role: 'admin' | 'interviewer' | 'viewer' | null;
  /** GET /api/me: only what the gated items (Ask Hiku, Calibration) read. */
  me?: MeResponse | null;
};

let mockAuth: MockAuth;

vi.mock('../lib/auth', () => ({
  useAuth: () => mockAuth,
}));

function setAuth(overrides: Partial<MockAuth> = {}) {
  mockAuth = {
    user: { id: 'u1', email: 'recruiter@example.com' },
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

/** Convenience: read the inert attribute (React 19 sets `inert`). */
function sidebarInert(): boolean {
  const aside = document.getElementById('app-sidebar');
  expect(aside).not.toBeNull();
  return aside?.hasAttribute('inert') ?? false;
}

const phoneHealth = (halted: boolean, haltReason: string | null = null) => ({
  ok: true,
  enabled: true,
  status: 'ok',
  reasons: [],
  admission: { control_present: true, halted, halt_reason: haltReason },
});

beforeEach(() => {
  setAuth();
  mockListR1Queue.mockReset();
  mockListR1Queue.mockResolvedValue({ r1_deployed: false, total: 0, rounds: [] });
  getPhoneHealth.mockReset();
  getPhoneHealth.mockResolvedValue(phoneHealth(false));
  // M045: an API without `/api/phone/halt-state` (404) unless a test says otherwise, so the suites
  // below read the switch from `/api/phone/health` as before. Each test starts a fresh session.
  resetPhoneHaltReadForTests();
  getPhoneHaltState.mockReset();
  getPhoneHaltState.mockRejectedValue(Object.assign(new Error('not_found'), { status: 404 }));
  resetBotKnowledgeArmedCache();
  getBotKnowledgeOverview.mockReset();
  getBotKnowledgeOverview.mockResolvedValue({ armed: false });
});

describe('a page never outlives its URL', () => {
  /** A record page with no stale guard, which is what most routed pages are. */
  function RecordPage({ reads }: { reads: Record<string, Promise<string>> }) {
    const { id } = useParams<{ id: string }>();
    const [name, setName] = useState('Loading');
    useEffect(() => {
      void reads[id ?? ''].then(setName);
    }, [id, reads]);
    return (
      <>
        <p data-testid="record-name">{name}</p>
        <Link to="/candidates/second">Open the second record</Link>
      </>
    );
  }

  it('drops a read still in flight when the path changes under the same route', async () => {
    // One route serves every id, so without a key on the path the page stays
    // mounted: the first read then lands late and puts one person's record
    // under the other person's URL.
    let finishFirst: (name: string) => void = () => {};
    const reads = {
      first: new Promise<string>((resolve) => {
        finishFirst = resolve;
      }),
      second: Promise.resolve('Second person'),
    };
    render(
      <MemoryRouter initialEntries={['/candidates/first']}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/candidates/:id" element={<RecordPage reads={reads} />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByRole('link', { name: 'Open the second record' }));
    expect(await screen.findByText('Second person')).toBeInTheDocument();

    await act(async () => {
      finishFirst('First person');
      await reads.first;
    });
    expect(screen.getByTestId('record-name')).toHaveTextContent('Second person');
  });
});

describe('Layout shell', () => {
  it('renders landmarks and skip link', () => {
    renderLayout();
    expect(document.querySelector('aside')).toBeInTheDocument();
    expect(document.querySelector('nav[aria-label="Main navigation"]')).toBeInTheDocument();
    const main = document.querySelector('main#main-content');
    expect(main).toBeInTheDocument();
    expect(main).toHaveAttribute('tabindex', '-1');
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skip).toHaveAttribute('href', '#main-content');
  });

  it('renders the HIKU logo in the sidebar', () => {
    renderLayout();
    const aside = document.querySelector('aside');
    expect(aside).not.toBeNull();
    const { getByRole, getByText } = within(aside as HTMLElement);
    expect(getByRole('img', { name: 'HIKU' })).toBeInTheDocument();
    expect(getByText('Recruiting workspace')).toBeInTheDocument();
  });

  it('renders Workspace nav: Dashboard, Candidates, Agents', () => {
    renderLayout();
    expect(screen.getByRole('link', { name: /^Dashboard$/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Candidates$/ })).toBeInTheDocument();
    // Renamed from "Roles" (owner request); the route stays /roles.
    expect(screen.getByRole('link', { name: /^Agents$/ })).toHaveAttribute('href', '/roles');
    expect(screen.queryByRole('link', { name: /^Roles$/ })).toBeNull();
  });

  it('titles the top bar "Agents" on /roles', () => {
    expect(pageTitleFor('/roles')).toBe('Agents');
  });

  /*
    Business impact (M031): admins only, as its page and API are (owner,
    2026-12-22). Right after Dashboard, in Workspace.
  */
  it('offers Business impact to an admin, right after Dashboard', () => {
    renderLayout();
    const workspace = screen.getByRole('group', { name: 'Workspace' });
    const link = within(workspace).getByRole('link', { name: /^Business impact$/ });
    expect(link).toHaveAttribute('href', '/impact');
    expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    const names = within(workspace).getAllByRole('link').map((item) => item.textContent);
    expect(names.slice(0, 2)).toEqual(['Dashboard', 'Business impact']);
  });

  it('does not offer Business impact to an interviewer: Candidates follows Dashboard', () => {
    setAuth({ role: 'interviewer' });
    renderLayout();
    expect(screen.queryByRole('link', { name: /Business impact/ })).not.toBeInTheDocument();
    const names = within(screen.getByRole('group', { name: 'Workspace' })).getAllByRole('link').map((item) => item.textContent);
    expect(names.slice(0, 2)).toEqual(['Dashboard', 'Candidates']);
  });

  /*
    The owner's list (2026-12-22): an interviewer's sidebar is exactly these six. Ask Hiku and R1
    interviews keep their own gates. An admin's and a viewer's whole lists are pinned beside it.
  */
  describe('the whole sidebar, by role', () => {
    const everything = (role: 'admin' | 'interviewer' | 'viewer'): MeResponse => ({
      userId: 'u1', email: 'recruiter@example.com', role, active: true, hiku: true, calibration: true,
    });
    const navItems = () =>
      within(screen.getByRole('navigation', { name: 'Main navigation' })).getAllByRole('link').map((item) => [item.textContent, item.getAttribute('href')]);
    // Bot knowledge is on (M057): it is an admin's entry only.
    beforeEach(() => getBotKnowledgeOverview.mockResolvedValue({ armed: true, deployed: true, role: 'admin' }));

    it('an interviewer: exactly Ask Hiku, Dashboard, Candidates, R1 interviews, Agents, Phone calendar', async () => {
      setAuth({ role: 'interviewer', me: everything('interviewer') });
      mockListR1Queue.mockResolvedValue({ r1_deployed: true, total: 0, rounds: [] });
      renderLayout();
      await screen.findByRole('link', { name: 'R1 interviews' });
      expect(navItems()).toEqual([
        ['Ask Hiku', '/ask-hiku'],
        ['Dashboard', '/dashboard'],
        ['Candidates', '/candidates'],
        ['R1 interviews', '/interviews'],
        ['Agents', '/roles'],
        ['Phone calendar', '/phone-calendar'],
      ]);
      expect(getBotKnowledgeOverview).not.toHaveBeenCalled();
    });

    it('an interviewer without Ask Hiku, on a server without R1: the other four', async () => {
      setAuth({ role: 'interviewer', me: { ...everything('interviewer'), hiku: false } });
      renderLayout();
      await act(async () => { await Promise.resolve(); });
      expect(navItems().map(([name]) => name)).toEqual(['Dashboard', 'Candidates', 'Agents', 'Phone calendar']);
    });

    it('an admin: every item, with Bot knowledge after Agents', async () => {
      setAuth({ role: 'admin', me: everything('admin') });
      mockListR1Queue.mockResolvedValue({ r1_deployed: true, total: 0, rounds: [] });
      renderLayout();
      await screen.findByRole('link', { name: 'R1 interviews' });
      await screen.findByRole('link', { name: 'Bot knowledge' });
      expect(navItems().map(([name]) => name)).toEqual([
        'Ask Hiku', 'Dashboard', 'Business impact', 'Calibration', 'Candidates', 'R1 interviews', 'Agents', 'Bot knowledge',
        'Ashby Live Jobs', 'Mission Control', 'Phone calendar', 'WhatsApp',
      ]);
    });

    it('a viewer: the four pages, as before', async () => {
      setAuth({ role: 'viewer', me: everything('viewer') });
      mockListR1Queue.mockResolvedValue({ r1_deployed: true, total: 0, rounds: [] });
      renderLayout();
      await screen.findByRole('link', { name: 'R1 interviews' });
      expect(navItems().map(([name]) => name)).toEqual(['Dashboard', 'Candidates', 'R1 interviews', 'Agents']);
    });
  });

  it('does not offer Business impact to a viewer, whose page would only say no', () => {
    setAuth({ role: 'viewer' });
    renderLayout();
    expect(screen.queryByRole('link', { name: /Business impact/ })).not.toBeInTheDocument();
  });

  it('marks Business impact current on its route and names the page there', () => {
    renderLayout('/impact?weeks=4');
    expect(screen.getByRole('link', { name: /^Business impact$/ })).toHaveAttribute('aria-current', 'page');
    expect(pageTitleFor('/impact')).toBe('Business impact');
    expect(document.title).toBe('Business impact · HIKU');
  });

  // Exact names throughout, so the Ashby link ("Ashby Live Jobs", formerly
  // "Ashby Mission Control") and Mission Control can never be confused.
  const MISSION_CONTROL = { name: /^Mission Control$/ };
  const ASHBY_MISSION_CONTROL = { name: /^Ashby Live Jobs$/ };

  it('renders Mission Control under Operations for admins only', () => {
    renderLayout();
    expect(screen.getByRole('link', MISSION_CONTROL)).toHaveAttribute('href', '/mission-control');
    expect(screen.getByText('Operations')).toBeInTheDocument();
  });

  it('never renders Mission Control for non-admins', () => {
    setAuth({ role: 'interviewer' });
    renderLayout();
    expect(screen.queryByRole('link', MISSION_CONTROL)).not.toBeInTheDocument();
  });

  it('renders Ashby Live Jobs under Operations for an admin, pointing at its route', () => {
    renderLayout();
    const operations = screen.getByRole('group', { name: 'Operations' });
    const link = within(operations).getByRole('link', ASHBY_MISSION_CONTROL);
    expect(link).toHaveAttribute('href', '/ashby-mission-control');
    // Same decorative-icon contract as every other nav item.
    const svg = link.querySelector('svg');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('stroke', 'currentColor');
  });

  it('orders Ashby Live Jobs directly above Mission Control', () => {
    renderLayout();
    const operations = screen.getByRole('group', { name: 'Operations' });
    const names = within(operations)
      .getAllByRole('link')
      .map((link) => link.textContent);
    expect(names).toEqual(['Ashby Live Jobs', 'Mission Control', 'Phone calendar', 'WhatsApp']);
  });

  it('M052: WhatsApp sits next to the phone calendar for an admin', () => {
    renderLayout();
    expect(screen.getByRole('link', { name: 'WhatsApp' })).toHaveAttribute('href', '/whatsapp');
    expect(pageTitleFor('/whatsapp')).toBe('WhatsApp');
    expect(pageTitleFor('/whatsapp?tab=chats')).toBe('WhatsApp');
  });

  it('marks Ashby Live Jobs active on its own route, and not Mission Control', () => {
    renderLayout('/ashby-mission-control');
    expect(screen.getByRole('link', ASHBY_MISSION_CONTROL)).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', MISSION_CONTROL)).not.toHaveAttribute('aria-current');
  });

  it('titles the top bar "Ashby Live Jobs" on its route', () => {
    expect(pageTitleFor('/ashby-mission-control')).toBe('Ashby Live Jobs');
    expect(pageTitleFor('/mission-control')).toBe('Mission Control');
  });

  it('titles the top bar "R1 settings" on /admin/r1, not "HIKU"', () => {
    expect(pageTitleFor('/admin/r1')).toBe('R1 settings');
    expect(pageTitleFor('/interviews/20000000-0000-4000-8000-000000000001')).toBe('R1 review');
    // Unrelated admin-looking paths keep their own titles.
    expect(pageTitleFor('/mission-control')).toBe('Mission Control');
    expect(pageTitleFor('/admin')).toBe('HIKU');
  });

  /*
    The Operations GROUP is no longer admin-only, because the phone calendar
    inside it is an interviewer's page too — that is the API's rule
    ("interviewer or above"), and the nav mirrors it. WhatsApp is an admin's
    (owner, 2026-12-22). Mission Control's and Ashby Live Jobs' own
    visibility is admin-only: both routes are `requireRole="admin"`, so offering an
    interviewer a link that redirects to /unauthorized would be worse than
    not showing it.
  */
  it('renders Operations with only the phone calendar for an interviewer', () => {
    setAuth({ role: 'interviewer' });
    renderLayout();
    expect(screen.getByText('Operations')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Phone calendar/i })).toHaveAttribute(
      'href',
      '/phone-calendar',
    );
    expect(within(screen.getByRole('group', { name: 'Operations' })).getAllByRole('link')).toHaveLength(1);
    expect(screen.queryByRole('link', { name: 'WhatsApp' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', MISSION_CONTROL)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', ASHBY_MISSION_CONTROL)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Mission Control/i })).not.toBeInTheDocument();
  });

  it('renders the phone calendar alongside Mission Control for an admin', () => {
    renderLayout();
    const operations = screen.getByRole('group', { name: 'Operations' });
    expect(within(operations).getByRole('link', MISSION_CONTROL)).toBeInTheDocument();
    expect(
      within(operations).getByRole('link', { name: /Phone calendar/i }),
    ).toBeInTheDocument();
  });

  it('shows a viewer no Operations group at all', () => {
    setAuth({ role: 'viewer' });
    renderLayout();
    expect(screen.queryByText('Operations')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Phone calendar/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Mission Control/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'WhatsApp' })).not.toBeInTheDocument();
  });

  /** The dot printed in front of a service-state word, inside the same span. */
  const serviceDot = (word: HTMLElement) => word.querySelector('[aria-hidden="true"]');

  it('shows the API online status', async () => {
    renderLayout();
    const word = await screen.findByText('Online');
    expect(word).toBeInTheDocument();
    // Mission Control prints the same state as a green "Operational".
    expect(serviceDot(word)).toHaveClass('bg-success');
  });

  it('shows maintenance state from /api/status', async () => {
    const apiMock = await import('../api');
    (apiMock.api as any).status = () =>
      Promise.resolve({
        status: 'maintenance',
        maintenance: { enabled: true, reason: 'window', updated_at: null },
        updated_at: '2026-01-01T00:00:00.000Z',
      });
    const { Layout: LayoutAgain } = await import('./Layout');
    render(
      <MemoryRouter initialEntries={['/candidates']}>
        <LayoutAgain />
      </MemoryRouter>,
    );
    const word = await screen.findByText('Maintenance');
    expect(word).toBeInTheDocument();
    // Mission Control prints the same state as an olive "Maintenance mode".
    expect(serviceDot(word)).toHaveClass('bg-warning');
    (apiMock.api as any).status = () =>
      Promise.resolve({ status: 'ok', maintenance: null, updated_at: '2026-01-01T00:00:00.000Z' });
  });

  it('keeps Checking muted and an unreachable API crimson', async () => {
    const apiMock = await import('../api');
    let refuse: (reason: unknown) => void = () => {};
    (apiMock.api as any).status = () =>
      new Promise((_resolve, reject) => {
        refuse = reject;
      });
    renderLayout();
    expect(serviceDot(screen.getByText('Checking…'))).toHaveClass('bg-ink-muted');
    await act(async () => refuse(new Error('unreachable')));
    expect(serviceDot(await screen.findByText('API offline'))).toHaveClass('bg-error');
    (apiMock.api as any).status = () =>
      Promise.resolve({ status: 'ok', maintenance: null, updated_at: '2026-01-01T00:00:00.000Z' });
  });

  it('shows user email, role chip, and sign-out when authenticated', () => {
    renderLayout();
    expect(screen.getByText('recruiter@example.com')).toBeInTheDocument();
    expect(screen.getByText('Admin')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  /*
    M007/S05: the top bar held a lone "Recruiter workspace" pill and, on
    desktop, a copy of the page's own <h1>. It is now a mobile-only bar that
    names the page beside the brand; desktop has the sidebar and the <h1>.
  */
  it('renders no decorative workspace pill', () => {
    renderLayout();
    expect(screen.queryByText('Recruiter workspace')).not.toBeInTheDocument();
  });

  it('keeps the top bar to small screens, naming the current page there', () => {
    renderLayout('/phone-calendar');
    const bar = document.querySelector('header');
    expect(bar).not.toBeNull();
    expect(bar?.className).toMatch(/(^|\s)lg:hidden(\s|$)/);
    expect(within(bar as HTMLElement).getByRole('button', { name: 'Open navigation menu' })).toBeInTheDocument();
    // The visible name is a duplicate of the announcer below, so it is
    // hidden from assistive technology rather than read twice.
    const visible = within(bar as HTMLElement).getByText('Phone calendar');
    expect(visible).toHaveAttribute('aria-hidden', 'true');
  });

  it('announces the page name politely at every width, and on navigation', async () => {
    const user = userEvent.setup();
    renderLayout('/dashboard');
    const announcer = document.querySelector('[aria-live="polite"]');
    expect(announcer).not.toBeNull();
    expect(announcer?.className).toContain('sr-only');
    // Not inside the mobile-only bar, so desktop keeps its announcements.
    expect(announcer?.closest('header')).toBeNull();
    expect(announcer?.textContent).toBe('Dashboard');

    await user.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    await user.click(screen.getByRole('link', { name: /^Agents$/ }));
    await waitFor(() => expect(announcer?.textContent).toBe('Agents'));
  });
});

describe('the R1 interviews item', () => {
  const answered = (r1_deployed: boolean, total: number) =>
    mockListR1Queue.mockResolvedValue({ r1_deployed, total, rounds: [] });

  it('sits in Workspace, between Candidates and Agents, on a server that runs R1', async () => {
    answered(true, 0);
    renderLayout();
    const link = await screen.findByRole('link', { name: 'R1 interviews' });
    expect(link).toHaveAttribute('href', '/interviews');
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).getAllByRole('link').map((item) => item.textContent).slice(0, 5)).toEqual([
      'Dashboard', 'Business impact', 'Candidates', 'R1 interviews', 'Agents',
    ]);
  });

  it('is there at once and asks nothing when the sign-in answer says the server runs R1', async () => {
    setAuth({ me: { userId: 'u1', email: null, role: 'admin', active: true, r1: true } });
    renderLayout();
    expect(screen.getByRole('link', { name: 'R1 interviews' })).toHaveAttribute('href', '/interviews');
    await act(async () => { await Promise.resolve(); });
    expect(mockListR1Queue).not.toHaveBeenCalled();
  });

  it('stays for rounds that already exist, on a server that no longer runs R1', async () => {
    answered(false, 3);
    renderLayout();
    expect(await screen.findByRole('link', { name: 'R1 interviews' })).toBeInTheDocument();
  });

  it('is hidden when R1 is not deployed and no round exists, and asks with dry runs counted', async () => {
    answered(false, 0);
    renderLayout();
    await waitFor(() => expect(mockListR1Queue).toHaveBeenCalledWith({ view: 'all', pageSize: 1, includeDryRuns: true }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('link', { name: 'R1 interviews' })).toBeNull();
  });

  it('never flashes in before the answer', async () => {
    mockListR1Queue.mockReturnValue(new Promise(() => undefined));
    renderLayout();
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('link', { name: 'R1 interviews' })).toBeNull();
  });

  it('shows when the read fails: not knowing is no reason to take the way there away', async () => {
    mockListR1Queue.mockRejectedValue(new Error('service_unavailable'));
    renderLayout();
    expect(await screen.findByRole('link', { name: 'R1 interviews' })).toBeInTheDocument();
  });

  it.each(['admin', 'interviewer', 'viewer'] as const)('shows for %s: everyone who can read rounds', async (role) => {
    setAuth({ role });
    answered(true, 0);
    renderLayout();
    expect(await screen.findByRole('link', { name: 'R1 interviews' })).toBeInTheDocument();
  });

  it('stays marked on the review page, and asks once for the whole session', async () => {
    answered(true, 1);
    renderLayout('/interviews/round-1');
    const link = await screen.findByRole('link', { name: 'R1 interviews' });
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(mockListR1Queue).toHaveBeenCalledTimes(1);
  });

  it('names the queue and the review page apart', () => {
    expect(pageTitleFor('/interviews')).toBe('R1 interviews');
    expect(pageTitleFor('/interviews/round-1')).toBe('R1 review');
  });

  it('stays marked on Meet bookings, which has a name and no item of its own', async () => {
    answered(true, 1);
    renderLayout('/interviews/meet-bookings');
    const link = await screen.findByRole('link', { name: 'R1 interviews' });
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: 'Meet bookings' })).toBeNull();
    expect(pageTitleFor('/interviews/meet-bookings')).toBe('Meet bookings');
    await waitFor(() => expect(document.title).toBe('Meet bookings · HIKU'));
  });
});

describe('Layout: the tab title', () => {
  it.each([
    ['/candidates', 'Candidates · HIKU'],
    ['/candidates/some-id', 'Candidate · HIKU'],
    ['/roles', 'Agents · HIKU'],
    ['/mission-control', 'Mission Control · HIKU'],
    ['/ashby-mission-control', 'Ashby Live Jobs · HIKU'],
  ])('names %s, and never a person', async (path, title) => {
    renderLayout(path);
    await waitFor(() => expect(document.title).toBe(title));
  });
});

describe('Layout: the desk and the sheet', () => {
  it('lays the page on one opaque sheet, inset 8px from the window', () => {
    renderLayout();
    const main = document.querySelector('main#main-content');
    expect(main).toHaveClass('sheet', 'm-2');
  });

  it('sets a 232px sidebar on the desk that stays on screen at any scroll', () => {
    renderLayout();
    const aside = document.getElementById('app-sidebar');
    // The window's height, also when the shell is drawn at 80% (a viewport unit inside the zoom is drawn at 0.8).
    expect(aside).toHaveClass('w-[232px]', 'bg-surface-tertiary', 'lg:sticky', 'lg:top-0', 'lg:h-[calc(100vh/var(--app-zoom,1))]');
  });

  it('is sidebar B on a wide screen: 212px, its brand without the scope line, groups 20px apart (owner, 2026-12-10)', () => {
    renderLayout();
    const aside = document.getElementById('app-sidebar')!;
    // The drawer under 1024px keeps its 232px; only the pill reaches it.
    expect(aside).toHaveClass('w-[232px]', 'lg:w-[212px]');
    expect(within(aside).getByText('Recruiting workspace')).toHaveClass('lg:hidden');
    expect(within(aside).getByRole('group', { name: 'Workspace' })).toHaveClass('mt-6', 'lg:mt-5');
    const current = within(aside).getByRole('link', { name: 'Dashboard' });
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current).toHaveClass('rounded-full', 'bg-info', 'text-surface');
  });

  it('draws the whole shell, sidebar and page, at 80% on a wide screen (owner, 2026-12-10)', () => {
    renderLayout();
    const aside = document.getElementById('app-sidebar')!;
    const root = aside.parentElement!;
    expect(root).toHaveClass('app-scale-80', 'min-h-[calc(100vh/var(--app-zoom,1))]');
    expect(root).toContainElement(document.querySelector('main#main-content') as HTMLElement);
  });

  it('keeps the drawer motion to the slide-over duration, with no overshoot', () => {
    renderLayout();
    const aside = document.getElementById('app-sidebar');
    expect(aside?.className).toContain('duration-[220ms]');
    expect(aside?.className).not.toMatch(/cubic-bezier/);
  });

  it('names the sign-out control though it is an icon', () => {
    renderLayout();
    expect(screen.getByRole('button', { name: 'Sign out' }).querySelector('svg')).toBeInTheDocument();
  });

});

describe('Layout: a calling halt', () => {
  const PAUSED = 'Calling halted — operator pause';

  /** Answers the read, then moves the clock past the shortest gap between two. */
  async function afterTheGap(reads: number) {
    await waitFor(() => expect(getPhoneHealth).toHaveBeenCalledTimes(reads));
    const later = Date.now() + 16_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, 'matchMedia');
  });

  it.each(['admin', 'interviewer'] as const)('tells %s, whichever page they are on', async (role) => {
    setAuth({ role });
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout('/phone-calendar');
    expect(await screen.findByText(PAUSED)).toHaveAttribute('role', 'status');
  });

  it('names a halt nobody here can lift, in the same line', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'legal_hold'));
    renderLayout();
    expect(await screen.findByText('Calling halted — legal hold')).toBeInTheDocument();
  });

  it('offers no Halt or Resume button, which stay in Mission Control', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout();
    await screen.findByText(PAUSED);
    expect(screen.queryByRole('button', { name: /halt|resume/i })).not.toBeInTheDocument();
  });

  it('asks nothing for a viewer, because the read would answer 403 on every route', async () => {
    setAuth({ role: 'viewer' });
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout();
    expect(await screen.findByText('Online')).toBeInTheDocument();
    expect(getPhoneHealth).not.toHaveBeenCalled();
    expect(screen.queryByText(/calling/i)).not.toBeInTheDocument();
  });

  it('says nothing while calling is on', async () => {
    renderLayout();
    await waitFor(() => expect(getPhoneHealth).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Online')).toBeInTheDocument();
    expect(screen.queryByText(/calling/i)).not.toBeInTheDocument();
  });

  it.each([
    ['a failed read', () => getPhoneHealth.mockRejectedValue(new Error('nope'))],
    ['screening turned off', () => getPhoneHealth.mockResolvedValue({ ok: true, enabled: false, status: 'disabled', reasons: [], admission: null })],
    ['a missing control row', () => getPhoneHealth.mockResolvedValue({ ...phoneHealth(true), admission: { control_present: false, halted: true, halt_reason: null } })],
  ])('claims no halt from %s', async (_label, arrange) => {
    arrange();
    renderLayout();
    await waitFor(() => expect(getPhoneHealth).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Online')).toBeInTheDocument();
    expect(screen.queryByText(/calling/i)).not.toBeInTheDocument();
  });

  it('takes the line down when the halt is lifted and the tab comes back', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout();
    await screen.findByText(PAUSED);
    await afterTheGap(1);
    getPhoneHealth.mockResolvedValue(phoneHealth(false));
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByText(PAUSED)).not.toBeInTheDocument());
    expect(getPhoneHealth).toHaveBeenCalledTimes(2);
  });

  it('keeps the line through a re-read that fails: that says nothing about the switch', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout();
    await screen.findByText(PAUSED);
    await afterTheGap(1);
    getPhoneHealth.mockRejectedValue(new Error('nope'));
    fireEvent.focus(window);
    await waitFor(() => expect(getPhoneHealth).toHaveBeenCalledTimes(2));
    expect(screen.getByText(PAUSED)).toBeInTheDocument();
  });

  it('reads again on a route change, but not on every one', async () => {
    const user = userEvent.setup();
    renderLayout('/dashboard');
    await waitFor(() => expect(getPhoneHealth).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('link', { name: /^Candidates$/ }));
    await waitFor(() => expect(document.title).toBe('Candidates · HIKU'));
    expect(getPhoneHealth).toHaveBeenCalledTimes(1);

    await afterTheGap(1);
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'emergency_stop'));
    await user.click(screen.getByRole('link', { name: /^Agents$/ }));
    expect(await screen.findByText('Calling halted — emergency stop')).toBeInTheDocument();
    expect(getPhoneHealth).toHaveBeenCalledTimes(2);
  });

  it('sits in the sidebar at a desk, where it stays on screen', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout();
    expect((await screen.findAllByText(PAUSED))).toHaveLength(1);
    expect(document.getElementById('app-sidebar')).toContainElement(screen.getByText(PAUSED));
  });

  it('sits under the top bar on a narrow screen, where the sidebar is folded away', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout();
    expect((await screen.findAllByText(PAUSED))).toHaveLength(1);
    expect(document.getElementById('app-sidebar')).not.toContainElement(screen.getByText(PAUSED));
  });

  it('has no axe violations with the line up', async () => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    const { container } = renderLayout();
    await screen.findByText(PAUSED);
    await expect(container).toHaveNoViolations();
  });
});

describe('Layout: the halt read from /api/phone/halt-state (M045)', () => {
  const PAUSED = 'Calling halted — operator pause';
  const haltState = (halted: boolean, haltReason: string | null = null) => ({
    ok: true,
    enabled: true,
    admission: { control_present: true, halted, halt_reason: haltReason },
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Moves the clock past the shortest gap between two automatic reads. */
  function pastTheGap() {
    const later = Date.now() + 16_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
  }

  it('reads the light route when the API has it, and never the audited health read', async () => {
    getPhoneHaltState.mockResolvedValue(haltState(true, 'operator_pause'));
    renderLayout();
    expect(await screen.findByText(PAUSED)).toHaveAttribute('role', 'status');
    expect(getPhoneHaltState).toHaveBeenCalledTimes(1);
    expect(getPhoneHealth).not.toHaveBeenCalled();
  });

  it('keeps the same throttle: once per route change past the gap, never in between', async () => {
    const user = userEvent.setup();
    getPhoneHaltState.mockResolvedValue(haltState(false));
    renderLayout('/dashboard');
    await waitFor(() => expect(getPhoneHaltState).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('link', { name: /^Candidates$/ }));
    await waitFor(() => expect(document.title).toBe('Candidates · HIKU'));
    expect(getPhoneHaltState).toHaveBeenCalledTimes(1);
    pastTheGap();
    getPhoneHaltState.mockResolvedValue(haltState(true, 'emergency_stop'));
    await user.click(screen.getByRole('link', { name: /^Agents$/ }));
    expect(await screen.findByText('Calling halted — emergency stop')).toBeInTheDocument();
    expect(getPhoneHaltState).toHaveBeenCalledTimes(2);
    expect(getPhoneHealth).not.toHaveBeenCalled();
  });

  it('on a 404 reads the health route instead, and does not try the missing route again this session', async () => {
    const user = userEvent.setup();
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout('/dashboard');
    expect(await screen.findByText(PAUSED)).toBeInTheDocument();
    expect(getPhoneHaltState).toHaveBeenCalledTimes(1);
    expect(getPhoneHealth).toHaveBeenCalledTimes(1);
    pastTheGap();
    getPhoneHealth.mockResolvedValue(phoneHealth(false));
    await user.click(screen.getByRole('link', { name: /^Candidates$/ }));
    await waitFor(() => expect(screen.queryByText(PAUSED)).not.toBeInTheDocument());
    expect(getPhoneHealth).toHaveBeenCalledTimes(2);
    // Remembered: the missing route was asked once, not on every navigation.
    expect(getPhoneHaltState).toHaveBeenCalledTimes(1);
  });

  it('a failure that is not a 404 says nothing about the route: no fallback, the line stays, and it is asked again next time', async () => {
    getPhoneHaltState.mockResolvedValue(haltState(true, 'operator_pause'));
    renderLayout();
    await screen.findByText(PAUSED);
    pastTheGap();
    getPhoneHaltState.mockRejectedValue(Object.assign(new Error('internal_error'), { status: 500 }));
    fireEvent.focus(window);
    await waitFor(() => expect(getPhoneHaltState).toHaveBeenCalledTimes(2));
    expect(getPhoneHealth).not.toHaveBeenCalled();
    expect(screen.getByText(PAUSED)).toBeInTheDocument();
  });

  it.each([
    ['snake_case', { halted: true, control_present: true, halt_reason: 'legal_hold' }],
    ['camelCase', { halted: true, controlPresent: true, haltReason: 'legal_hold' }],
  ])('reads the switch from its three fields at the top level (%s)', async (_shape, answer) => {
    getPhoneHaltState.mockResolvedValue(answer);
    renderLayout();
    expect(await screen.findByText('Calling halted — legal hold')).toBeInTheDocument();
  });

  it.each([
    ['screening turned off', { enabled: false, admission: null }],
    ['screening turned off, even with a halt beside it', { enabled: false, halted: true, control_present: true, halt_reason: 'operator_pause' }],
    ['screening turned off, with a halted admission block', { enabled: false, admission: { control_present: true, halted: true, halt_reason: 'legal_hold' } }],
    ['a missing control row', { admission: { control_present: false, halted: true, halt_reason: null } }],
  ])('claims no halt from %s, and never reads the health route for it', async (_label, answer) => {
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    getPhoneHaltState.mockResolvedValue(answer);
    renderLayout();
    await waitFor(() => expect(getPhoneHaltState).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Online')).toBeInTheDocument();
    expect(screen.queryByText(/calling/i)).not.toBeInTheDocument();
    expect(getPhoneHealth).not.toHaveBeenCalled();
  });

  it.each([
    ['an answer that does not describe the switch', { ok: true }],
    ['an admission block missing a field', { admission: { control_present: true, halted: true } }],
    ['a halted flag that is not a boolean', { admission: { control_present: true, halted: 'yes', halt_reason: null } }],
    ['top-level fields without the reason', { control_present: true, halted: true }],
    ['a null admission block', { enabled: true, admission: null }],
    ['an enabled flag that is not a boolean', { enabled: 'yes', admission: { control_present: true, halted: true, halt_reason: null } }],
    ['not an object', ['halted']],
  ])('treats %s as no usable route: reads health, shows the halt it reports, and remembers', async (_label, answer) => {
    const user = userEvent.setup();
    getPhoneHaltState.mockResolvedValue(answer);
    getPhoneHealth.mockResolvedValue(phoneHealth(true, 'operator_pause'));
    renderLayout('/dashboard');
    expect(await screen.findByText(PAUSED)).toBeInTheDocument();
    expect(getPhoneHaltState).toHaveBeenCalledTimes(1);
    expect(getPhoneHealth).toHaveBeenCalledTimes(1);
    pastTheGap();
    await user.click(screen.getByRole('link', { name: /^Candidates$/ }));
    await waitFor(() => expect(getPhoneHealth).toHaveBeenCalledTimes(2));
    expect(getPhoneHaltState).toHaveBeenCalledTimes(1);
  });

  it('asks nothing for a viewer', async () => {
    setAuth({ role: 'viewer' });
    renderLayout();
    expect(await screen.findByText('Online')).toBeInTheDocument();
    expect(getPhoneHaltState).not.toHaveBeenCalled();
    expect(getPhoneHealth).not.toHaveBeenCalled();
  });
});

describe('Layout mobile drawer', () => {
  it('is inert (out of tab order/a11y tree) while closed', () => {
    renderLayout();
    expect(sidebarInert()).toBe(true);
  });

  it('opens via the menu toggle and reflects state with aria-expanded', async () => {
    const user = userEvent.setup();
    renderLayout();
    const toggle = screen.getByRole('button', { name: 'Open navigation menu' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-controls', 'app-sidebar');
    await user.click(toggle);
    // Toggle now reads "Close navigation menu" (multiple close affordances
    // exist: toggle, sidebar ✕, backdrop).
    expect(
      screen.getAllByRole('button', { name: 'Close navigation menu' }).length,
    ).toBeGreaterThanOrEqual(1);
    expect(sidebarInert()).toBe(false);
    // Focus moves into the drawer (first nav link).
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /^Dashboard$/ })).toHaveFocus();
    });
  });

  it('closes on backdrop click and returns focus to the toggle', async () => {
    const user = userEvent.setup();
    renderLayout();
    const toggle = screen.getByRole('button', { name: 'Open navigation menu' });
    await user.click(toggle);
    // The backdrop is a full-screen close button.
    const backdrop = screen.getAllByRole('button', { name: 'Close navigation menu' })[0];
    fireEvent.click(backdrop);
    expect(sidebarInert()).toBe(true);
    await waitFor(() => expect(toggle).toHaveFocus());
  });

  it('closes on Escape and returns focus to the toggle', async () => {
    const user = userEvent.setup();
    renderLayout();
    const toggle = screen.getByRole('button', { name: 'Open navigation menu' });
    await user.click(toggle);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(sidebarInert()).toBe(true);
    await waitFor(() => expect(toggle).toHaveFocus());
  });

  it('locks body scroll while the drawer is open and restores it after', async () => {
    const user = userEvent.setup();
    renderLayout();
    await user.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(document.body.style.overflow).toBe(''));
  });

  it('closes the drawer when a nav link is activated', async () => {
    const user = userEvent.setup();
    renderLayout();
    await user.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    expect(sidebarInert()).toBe(false);
    // Clicking a nav link closes the drawer (and navigates).
    await user.click(screen.getByRole('link', { name: /^Candidates$/ }));
    await waitFor(() => expect(sidebarInert()).toBe(true));
  });

  it('is not inert when the drawer is open', async () => {
    const user = userEvent.setup();
    renderLayout();
    await user.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    expect(sidebarInert()).toBe(false);
  });
});

describe('Layout a11y + reduced motion', () => {
  it('has no axe violations', async () => {
    const { container } = renderLayout();
    await expect(container).toHaveNoViolations();
  });

  it('has no axe violations with the drawer open', async () => {
    const user = userEvent.setup();
    const { container } = renderLayout();
    await user.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    await expect(container).toHaveNoViolations();
  });
});

describe('the Bot knowledge item (M057)', () => {
  const workspaceNames = () =>
    within(screen.getByRole('group', { name: 'Workspace' }))
      .getAllByRole('link')
      .map((item) => item.textContent);

  it('Bot knowledge is hidden for every role while the arm is off (lists unchanged)', async () => {
    const first = renderLayout();
    await waitFor(() => expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceNames()).toEqual(['Dashboard', 'Business impact', 'Candidates', 'Agents']);
    first.unmount();
    for (const role of ['interviewer', 'viewer'] as const) {
      setAuth({ role });
      const view = renderLayout();
      await act(async () => {
        await Promise.resolve();
      });
      expect(workspaceNames()).not.toContain('Bot knowledge');
      view.unmount();
    }
  });

  it('Bot knowledge sits right after Agents for admins when armed', async () => {
    getBotKnowledgeOverview.mockResolvedValue({ armed: true, deployed: true, role: 'admin' });
    renderLayout();
    const link = await screen.findByRole('link', { name: 'Bot knowledge' });
    expect(link).toHaveAttribute('href', '/bot-knowledge');
    expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(workspaceNames()).toEqual(['Dashboard', 'Business impact', 'Candidates', 'Agents', 'Bot knowledge']);
  });

  it('never for an interviewer or a viewer, and their shell makes no overview request', async () => {
    getBotKnowledgeOverview.mockResolvedValue({ armed: true, deployed: true, role: 'interviewer' });
    for (const role of ['interviewer', 'viewer'] as const) {
      setAuth({ role });
      const view = renderLayout();
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByRole('link', { name: 'Bot knowledge' })).toBeNull();
      view.unmount();
    }
    expect(getBotKnowledgeOverview).not.toHaveBeenCalled();
  });

  it('a failed read hides it', async () => {
    getBotKnowledgeOverview.mockRejectedValue(Object.assign(new Error('boom'), { status: 503 }));
    renderLayout();
    await waitFor(() => expect(getBotKnowledgeOverview).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('link', { name: 'Bot knowledge' })).toBeNull();
  });

  it('M067: shows how many sources wait for a review, and follows the page', async () => {
    const answer = (waiting: number | null) => ({ armed: true, deployed: true, role: 'admin', sources: { armed: true, deployed: true, enabled: true, in_use: true, waiting, needs_review: waiting, page_changed: 0, cannot_check: 0 } });
    getBotKnowledgeOverview.mockResolvedValue(answer(2));
    renderLayout();
    const link = await screen.findByRole('link', { name: 'Bot knowledge , 2 sources to review' });
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(1);
    // The page read the overview again after a source was made live.
    getBotKnowledgeOverview.mockResolvedValue(answer(1));
    await act(async () => {
      await readBotKnowledgeOverview('u1', { fresh: true });
    });
    await waitFor(() => expect(link).toHaveAccessibleName('Bot knowledge , 1 source to review'));
    getBotKnowledgeOverview.mockResolvedValue(answer(0));
    await act(async () => {
      await readBotKnowledgeOverview('u1', { fresh: true });
    });
    await waitFor(() => expect(link).toHaveAccessibleName('Bot knowledge'));
  });

  it('titles the page Bot knowledge', async () => {
    getBotKnowledgeOverview.mockResolvedValue({ armed: true, deployed: true, role: 'admin' });
    renderLayout('/bot-knowledge?tab=teach');
    expect(pageTitleFor('/bot-knowledge')).toBe('Bot knowledge');
    expect(document.title).toBe('Bot knowledge · HIKU');
    expect(await screen.findByRole('link', { name: 'Bot knowledge' })).toHaveAttribute('aria-current', 'page');
  });
});
