/**
 * M045 S11: the Dashboard in SERVER mode (`/api/me` says `serverCandidateList: true`). One
 * `/api/dashboard/summary` read gives the pipeline figures, the stage bars, the assessments and the
 * recent candidates; `/api/candidates/summary` is not read. The whole list is still read for what the
 * summary does not carry yet (the "Candidates added" chart, the phone-progress notice and the names
 * in the work queue). A 404 falls back to the legacy reads.
 *
 * Every name, email and id here is made up.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { signedIn } from '../test/signed-in';
import {
  stubMatchMedia,
  stubResizeObserver,
  stubCanvasContext,
  allowEchartsInitWarnings,
} from '../components/design/__tests__/helpers';

const { listCandidates, listNotificationIntents, getCandidatesSummary, getPhoneCalendar, getScreeningFunnel, listRoles, request } = vi.hoisted(() => ({
  listCandidates: vi.fn(),
  listNotificationIntents: vi.fn(),
  getCandidatesSummary: vi.fn(),
  getPhoneCalendar: vi.fn(),
  getScreeningFunnel: vi.fn(),
  listRoles: vi.fn(),
  request: vi.fn(),
}));

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);
vi.mock('../api', () => ({
  api: {
    getScreeningFunnel: (...args: unknown[]) => getScreeningFunnel(...args),
    listRoles: (...args: unknown[]) => listRoles(...args),
    listCandidates: (...args: unknown[]) => listCandidates(...args),
    listNotificationIntents: (...args: unknown[]) => listNotificationIntents(...args),
    getCandidatesSummary: (...args: unknown[]) => getCandidatesSummary(...args),
    getPhoneCalendar: (...args: unknown[]) => getPhoneCalendar(...args),
  },
  ApiError: class extends Error {},
}));
vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return { ...actual, apiClient: { ...actual.apiClient, request: (...args: unknown[]) => request(...args) } };
});

import { DashboardPage } from './DashboardPage';
import { ApiError } from '../lib/api-client';
import { resetServerListForTests } from '../lib/candidate-list-server';

const ME = { userId: 'u-admin', email: 'admin@example.test', role: 'admin' as const, active: true, serverCandidateList: true as const };

const recent = (i: number, status: string) => ({
  id: `c${i}`, name: `Made Up ${i}`, email: null, phone_e164: null, phone_valid: false, skills: [], experience_years: null,
  status, role_id: null, created_at: '2026-06-04T00:00:00Z',
});
const SUMMARY = {
  total: 40,
  arriving: 2,
  status: { new: 10, queued: 5, screening: 3, screened: 7, advanced: 6, rejected: 4, consent_declined: 5 },
  recommendation_distribution: { advance: 6, hold: 2, reject: 4 },
  assessed_count: 12,
  average_score: 61.5,
  recent: [recent(1, 'new'), recent(2, 'screened')],
  facts_as_of: null,
  pending_refresh: 0,
};
const FUNNEL = { range: { from: '2026-08-18', to: '2026-09-16' }, totals: {}, conversions: {}, series: [], refreshed_at: null, meta: { hr_tracking_configured: false, schema_current: true, rollup_refreshed_at: null, rollup_freshness_known: false, refresh_window_days: 30 } };

function wrap(ui: ReactNode) {
  return (
    <MemoryRouter initialEntries={['/dashboard']}>
      <Routes>
        <Route path="/dashboard" element={ui} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  stubResizeObserver();
  stubCanvasContext();
  stubMatchMedia(true, '(prefers-reduced-motion: reduce)');
  allowEchartsInitWarnings();
  vi.clearAllMocks();
  resetServerListForTests();
  signedIn.me = ME;
  listCandidates.mockResolvedValue([recent(1, 'new')]);
  listNotificationIntents.mockResolvedValue({ intents: [] });
  getCandidatesSummary.mockResolvedValue({ assessed_count: 1, average_score: 50, recommendation_distribution: { advance: 1, hold: 0, reject: 0 } });
  getPhoneCalendar.mockResolvedValue({ ok: true, enabled: true, range: { from: '', to: '' }, window: { time_zone: 'Asia/Kolkata', open_ist: '09:00:00', close_ist: '21:00:00' }, count: 0, truncated: false, appointments: [] });
  getScreeningFunnel.mockResolvedValue(FUNNEL);
  listRoles.mockResolvedValue([]);
  request.mockImplementation((path: string) =>
    path === '/api/dashboard/summary' ? Promise.resolve(SUMMARY) : Promise.reject(new Error(`unexpected ${path}`)),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetServerListForTests();
});

describe('DashboardPage, server mode', () => {
  it('draws the figures, stages, assessments and recent candidates from one summary read', async () => {
    render(wrap(<DashboardPage />));
    expect(await screen.findByRole('link', { name: 'Candidates: 40' })).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(1);
    expect(getCandidatesSummary).not.toHaveBeenCalled();
    // Awaiting screening (new), In screening (queued + screening), Awaiting decision (screened).
    expect(screen.getByRole('link', { name: 'Awaiting screening: 10' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'In screening: 8' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Awaiting decision: 7' })).toBeInTheDocument();
    // 10 decided of 35 considered (consent_declined leaves the denominator): 29%.
    expect(screen.getByText('10 of 35 decided (advanced or rejected).')).toBeInTheDocument();
    const assessments = screen.getByRole('region', { name: 'Assessments' });
    expect(within(assessments).getByText('61.5')).toBeInTheDocument();
    const recentPanel = screen.getByRole('region', { name: 'Recent candidates' });
    expect(within(recentPanel).getByText('40 total')).toBeInTheDocument();
    expect(within(recentPanel).getByRole('link', { name: 'Made Up 2' })).toBeInTheDocument();
    expect(within(recentPanel).getByRole('link', { name: 'View all' })).toBeInTheDocument();
    // Still read, for the intake chart, the phone notice and the work queue's names.
    expect(listCandidates).toHaveBeenCalledTimes(1);
  });

  it('a failed summary fails the panels it feeds, with a Retry, and the rest stay', async () => {
    request.mockRejectedValue(new ApiError('service_unavailable', 503, 'service_unavailable'));
    render(wrap(<DashboardPage />));
    expect((await screen.findAllByText('Not available because the pipeline figures did not load.')).length).toBeGreaterThan(0);
    expect(screen.getByRole('region', { name: 'Assessments' })).toHaveTextContent(/Try again/);
  });

  it('a 404 falls back to the legacy reads', async () => {
    request.mockRejectedValue(new ApiError('not_found', 404, 'not_found'));
    render(wrap(<DashboardPage />));
    await waitFor(() => expect(getCandidatesSummary).toHaveBeenCalled());
    expect(await screen.findByRole('link', { name: 'Candidates: 1' })).toBeInTheDocument();
  });
});
