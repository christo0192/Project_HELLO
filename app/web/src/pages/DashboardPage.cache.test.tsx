/**
 * M045 S14: the Dashboard on the browser data cache.
 *
 *   - A revisit inside the fresh window paints every held answer at once and makes no request for the
 *     reads that write nothing (the list, the assessments summary, the work queue, the scoreboard and
 *     its roles and jobs), and reads the audited phone schedule exactly once.
 *   - In server mode the summary (read repair) is read once on every visit too, never on focus.
 *   - No read is made again on focus, not even one older than its fresh window (pull request 580 review:
 *     before the cache a tab switch asked nothing).
 *   - Refresh still forgets every answer and reads each again.
 *
 * Every name, email and id here is made up.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClientProvider, focusManager } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedIn } from '../test/signed-in';
import {
  allowEchartsInitWarnings,
  stubCanvasContext,
  stubMatchMedia,
  stubResizeObserver,
} from '../components/design/__tests__/helpers';

const {
  listCandidates, listNotificationIntents, getCandidatesSummary, getPhoneCalendar, getScreeningFunnel, listRoles,
  listCandidateAshbyJobs, request,
} = vi.hoisted(() => ({
  listCandidates: vi.fn(),
  listNotificationIntents: vi.fn(),
  getCandidatesSummary: vi.fn(),
  getPhoneCalendar: vi.fn(),
  getScreeningFunnel: vi.fn(),
  listRoles: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  request: vi.fn(),
}));

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);
vi.mock('../api', () => ({
  api: {
    getScreeningFunnel: (...args: unknown[]) => getScreeningFunnel(...args),
    listRoles: (...args: unknown[]) => listRoles(...args),
    listCandidateAshbyJobs: (...args: unknown[]) => listCandidateAshbyJobs(...args),
    listCandidates: (...args: unknown[]) => listCandidates(...args),
    listNotificationIntents: (...args: unknown[]) => listNotificationIntents(...args),
    getCandidatesSummary: (...args: unknown[]) => getCandidatesSummary(...args),
    getPhoneCalendar: (...args: unknown[]) => getPhoneCalendar(...args),
  },
  ApiError: class extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));
vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return { ...actual, apiClient: { ...actual.apiClient, request: (...args: unknown[]) => request(...args) } };
});

import { DashboardPage } from './DashboardPage';
import { createAppQueryClient } from '../lib/query/client';
import { resetServerListForTests } from '../lib/candidate-list-server';

const ADMIN = { userId: 'u-admin', email: 'admin@example.test', role: 'admin' as const, active: true };

const CANDIDATES = [
  { id: 'c1', name: 'Made Up One', email: null, phone_e164: null, phone_valid: false, skills: [], experience_years: 2, status: 'new', role_id: null, created_at: '2026-06-01T00:00:00Z' },
  { id: 'c2', name: 'Made Up Two', email: null, phone_e164: null, phone_valid: false, skills: [], experience_years: null, status: 'screened', role_id: null, created_at: '2026-06-02T00:00:00Z' },
];
const SUMMARY = { assessed_count: 1, average_score: 64, recommendation_distribution: { advance: 1, hold: 0, reject: 0 } };
const SERVER_SUMMARY = {
  total: 40,
  arriving: 0,
  status: { new: 10, screened: 7 },
  recommendation_distribution: { advance: 6, hold: 2, reject: 4 },
  assessed_count: 12,
  average_score: 61.5,
  recent: [],
  added_per_day: [],
  phone_progress_unknown: false,
  facts_as_of: null,
  pending_refresh: 0,
};
const CALENDAR = {
  ok: true,
  enabled: true,
  range: { from: '', to: '' },
  window: { time_zone: 'Asia/Kolkata', open_ist: '09:00:00', close_ist: '21:00:00' },
  count: 0,
  truncated: false,
  appointments: [],
};
const FUNNEL = {
  range: { from: '2026-08-18', to: '2026-09-16' },
  totals: {},
  conversions: {},
  series: [],
  refreshed_at: null,
  meta: { hr_tracking_configured: false, schema_current: true, rollup_refreshed_at: null, rollup_freshness_known: false, refresh_window_days: 30 },
};

let client: QueryClient;

function renderDashboard() {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route path="/dashboard" element={<DashboardPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const READS_THAT_WRITE_NOTHING = [listCandidates, getCandidatesSummary, listNotificationIntents, getScreeningFunnel, listRoles, listCandidateAshbyJobs];

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

/** Make every held answer older than its fresh window. */
function ageEverything(ms: number) {
  for (const query of client.getQueryCache().getAll()) {
    query.setState({ ...query.state, dataUpdatedAt: query.state.dataUpdatedAt - ms });
  }
}

beforeEach(() => {
  stubResizeObserver();
  stubCanvasContext();
  stubMatchMedia(true, '(prefers-reduced-motion: reduce)');
  allowEchartsInitWarnings();
  vi.clearAllMocks();
  resetServerListForTests();
  client = createAppQueryClient();
  signedIn.me = ADMIN;
  listCandidates.mockResolvedValue(CANDIDATES);
  getCandidatesSummary.mockResolvedValue(SUMMARY);
  listNotificationIntents.mockResolvedValue({ intents: [] });
  getPhoneCalendar.mockResolvedValue(CALENDAR);
  getScreeningFunnel.mockResolvedValue(FUNNEL);
  listRoles.mockResolvedValue([]);
  listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  request.mockImplementation((path: string) =>
    path === '/api/dashboard/summary' ? Promise.resolve(SERVER_SUMMARY) : Promise.reject(new Error(`unexpected ${path}`)),
  );
});

afterEach(() => {
  client.clear();
  vi.unstubAllGlobals();
  resetServerListForTests();
  act(() => focusManager.setFocused(undefined));
});

describe('a revisit inside the fresh window', () => {
  it('paints the held answers at once, asks nothing that writes nothing, and reads the audited schedule once', async () => {
    const first = renderDashboard();
    await screen.findByRole('link', { name: 'Candidates: 2' });
    await screen.findByRole('link', { name: /average assessment score 64/i });
    await settle();
    for (const read of [...READS_THAT_WRITE_NOTHING, getPhoneCalendar]) expect(read).toHaveBeenCalledTimes(1);
    first.unmount();

    renderDashboard();
    // At once: the figures and the assessments, before any read could answer.
    expect(screen.getByRole('link', { name: 'Candidates: 2' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /average assessment score 64/i })).toBeInTheDocument();
    expect(screen.queryByText('Loading assessments…')).not.toBeInTheDocument();
    await settle();
    for (const read of READS_THAT_WRITE_NOTHING) expect(read).toHaveBeenCalledTimes(1);
    // The phone calendar writes an audit row: one read per visit, as before.
    expect(getPhoneCalendar).toHaveBeenCalledTimes(2);
  });

  it('in server mode reads the summary (read repair) once on every visit, and no list', async () => {
    signedIn.me = { ...ADMIN, serverCandidateList: true } as typeof ADMIN;
    const first = renderDashboard();
    await screen.findByRole('link', { name: 'Candidates: 40' });
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
    first.unmount();

    renderDashboard();
    expect(screen.getByRole('link', { name: 'Candidates: 40' })).toBeInTheDocument();
    await settle();
    expect(request).toHaveBeenCalledTimes(2);
    expect(listCandidates).not.toHaveBeenCalled();
    expect(getCandidatesSummary).not.toHaveBeenCalled();
    expect(listNotificationIntents).toHaveBeenCalledTimes(1);
  });
});

describe('on focus', () => {
  it('never reads the audited schedule or the server summary again', async () => {
    signedIn.me = { ...ADMIN, serverCandidateList: true } as typeof ADMIN;
    renderDashboard();
    await screen.findByRole('link', { name: 'Candidates: 40' });
    await settle();
    ageEverything(10 * 60_000);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
    expect(getPhoneCalendar).toHaveBeenCalledTimes(1);
  });

  it('reads nothing again, inside the fresh window or after it', async () => {
    renderDashboard();
    await screen.findByRole('link', { name: 'Candidates: 2' });
    await settle();
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    for (const read of READS_THAT_WRITE_NOTHING) expect(read).toHaveBeenCalledTimes(1);

    // Changed with the review of pull request 580: this asserted a second read of the 60-second reads
    // once older; no read refetches on focus any more.
    ageEverything(61_000);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    for (const read of [listCandidates, getCandidatesSummary, listNotificationIntents, getScreeningFunnel]) {
      expect(read).toHaveBeenCalledTimes(1);
    }
    expect(listRoles).toHaveBeenCalledTimes(1);
    expect(listCandidateAshbyJobs).toHaveBeenCalledTimes(1);
    expect(getPhoneCalendar).toHaveBeenCalledTimes(1);
  });
});

describe('a revisit whose read again fails', () => {
  it('shows the error panel, as a failed read on a visit did before the cache, and Retry opens on loading', async () => {
    const first = renderDashboard();
    await screen.findByRole('link', { name: /average assessment score 64/i });
    await settle();
    first.unmount();

    ageEverything(61_000);
    getCandidatesSummary.mockRejectedValueOnce(new Error('boom'));
    renderDashboard();
    // The held answer paints at once while it is read again.
    expect(screen.getByRole('link', { name: /average assessment score 64/i })).toBeInTheDocument();
    await settle();
    // That read failed: the panel says so (before the cache every visit's failed read showed this).
    const panel = screen.getByRole('region', { name: 'Assessments' });
    const alert = within(panel).getByRole('alert');
    expect(screen.queryByRole('link', { name: /average assessment score 64/i })).not.toBeInTheDocument();
    getCandidatesSummary.mockReturnValue(new Promise(() => {}));
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(panel).toHaveTextContent('Loading assessments…');
    expect(getCandidatesSummary).toHaveBeenCalledTimes(3);
  });
});

describe('Refresh', () => {
  it('forgets every answer and reads each again, each panel back in its loading state', async () => {
    renderDashboard();
    await screen.findByRole('link', { name: /average assessment score 64/i });
    await settle();
    getCandidatesSummary.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.getByRole('region', { name: 'Assessments' })).toHaveTextContent('Loading assessments…');
    for (const read of [listCandidates, getCandidatesSummary, listNotificationIntents, getPhoneCalendar]) {
      expect(read).toHaveBeenCalledTimes(2);
    }
  });
});
