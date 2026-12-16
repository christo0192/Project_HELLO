/**
 * CandidatesPage — the colour bar's groups (owner, 2026-12-16, and C1).
 *
 * - The bar prints its total, and with no other filter it is exactly the "All candidates N" figure for
 *   the chosen job (nobody missing, nobody twice).
 * - Choosing a group (or a Disconnected reason) never changes the bar's numbers.
 * - The row badge names the group; a Disconnected row says why in visible text.
 * - Rows from an API older than the groups get them worked out in the browser, and still add up.
 * - The date filters narrow by India days; the Scorecard date says when it cannot apply.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockRole } from '../test/helpers';
import { EMPTY_FUNNEL_TOTALS } from '../test/funnel';
import { groupEntry, groupFigure } from '../test/candidateFilters';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  uploadResume: vi.fn(),
  getScreeningFunnel: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    listCandidates: (...args: any[]) => mockApi.listCandidates(...args),
    uploadResume: (...args: any[]) => mockApi.uploadResume(...args),
    getScreeningFunnel: (...args: any[]) => mockApi.getScreeningFunnel(...args),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
  },
  ApiError: class extends Error {},
}));

const ROLES = [{ ...mockRole, id: 'r1', title: 'Sales Advisor' }];

const cand = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  role_id: 'r1',
  status: 'new',
  created_at: new Date().toISOString(),
  ...extra,
});

/** Rows as the API sends them now: every row carries its group (and Disconnected its reason). */
const WITH_GROUPS = [
  cand('c1', 'Ines Inprocess', { group: 'in_process', group_sub: null, scorecard_at: null }),
  cand('c2', 'Sam Select', { status: 'screened', latest_recommendation: 'advance', group: 'select', group_sub: null, scorecard_at: new Date().toISOString() }),
  cand('c3', 'Bo Borderline', { status: 'screened', latest_recommendation: 'hold', group: 'borderline', group_sub: null, scorecard_at: '2020-01-01T06:00:00.000Z' }),
  cand('c4', 'Rae Reject', { status: 'rejected', latest_recommendation: 'reject', group: 'reject', group_sub: null, scorecard_at: null }),
  cand('c5', 'Nat Noresponse', { status: 'queued', group: 'no_response', group_sub: null, scorecard_at: null }),
  cand('c6', 'Dee Disconnected', { status: 'new', group: 'disconnected', group_sub: 'archived_unscreened', scorecard_at: null }),
  cand('c7', 'Del Dropped', { status: 'queued', group: 'disconnected', group_sub: 'phone_failed', scorecard_at: null }),
  cand('c8', 'Ada Advanced', { status: 'advanced', group: 'advanced', group_sub: null, scorecard_at: null }),
  cand('c9', 'Hal Hired', { status: 'screened', latest_recommendation: 'advance', group: 'hired', group_sub: null, scorecard_at: null }),
];

function Probe() {
  return <output data-testid="location">{useLocation().search}</output>;
}

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <CandidatesPage />
      <Probe />
    </MemoryRouter>,
  );
}

const GROUPS = ['in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired'];
const figures = () => GROUPS.map((g) => Number(groupFigure(g)));
const barTotal = () => Number(document.querySelector('[data-group-total] span')?.textContent?.replace(/[,+]/g, ''));
const headingFigure = () => screen.getByRole('heading', { name: /^All candidates/ }).querySelector('span')?.textContent ?? '';
const names = () => Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map((row) => row.querySelector('a')?.textContent ?? '');

describe('CandidatesPage colour bar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.listRoles.mockResolvedValue(ROLES);
    mockApi.listCandidates.mockResolvedValue(WITH_GROUPS);
    mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
  });

  it('prints a total equal to the "All candidates N" figure, and the eight add up to it', async () => {
    renderPage();
    await screen.findByText('Ines Inprocess');
    expect(figures()).toEqual([1, 1, 1, 1, 1, 2, 1, 1]);
    expect(barTotal()).toBe(9);
    expect(headingFigure()).toBe('9');
    expect(figures().reduce((a, b) => a + b, 0)).toBe(barTotal());
  });

  it('choosing a group or a reason never changes the bar; the list narrows', async () => {
    renderPage();
    await screen.findByText('Ines Inprocess');
    const before = figures();
    fireEvent.click(groupEntry('disconnected'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('group=disconnected'));
    expect(groupEntry('disconnected')).toHaveAttribute('aria-pressed', 'true');
    expect(figures()).toEqual(before);
    expect(barTotal()).toBe(9);
    expect(headingFigure()).toBe('2 of 9');
    expect(names().sort()).toEqual(['Dee Disconnected', 'Del Dropped']);
    // The reason, visible under the badge; an archived-before-screening row offers no Start screening.
    expect(screen.getAllByText('Archived before screening').length).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: /Start screening/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Phone screen failed/ }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('status=phone_failed'));
    expect(names()).toEqual(['Del Dropped']);
    expect(figures()).toEqual(before);
    fireEvent.click(groupEntry('select'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/group=select(%2C|,)disconnected/));
    expect(names().sort()).toEqual(['Del Dropped', 'Sam Select']);
    expect(figures()).toEqual(before);
    // A second press clears Disconnected and its reason.
    fireEvent.click(groupEntry('disconnected'));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?group=select'));
  });

  it('a Date added filter re-bases the bar on what the list shows, and it still adds up', async () => {
    mockApi.listCandidates.mockResolvedValue([
      ...WITH_GROUPS,
      cand('c10', 'Old Olive', { created_at: '2020-01-01T06:00:00.000Z', group: 'select', group_sub: null, scorecard_at: null }),
    ]);
    renderPage('/candidates?added=7d');
    await screen.findByText('Ines Inprocess');
    expect(names()).not.toContain('Old Olive');
    expect(barTotal()).toBe(9);
    expect(figures().reduce((a, b) => a + b, 0)).toBe(9);
    expect(screen.getByText('Added: Last 7 days')).toBeInTheDocument();
  });

  it('Scorecard date: a null scorecard never matches', async () => {
    renderPage('/candidates?scored=30d');
    await screen.findByText('Sam Select');
    expect(names()).toEqual(['Sam Select']);
  });

  it('rows from an older API (no group fields): the groups are worked out, the bar adds up, the date note shows', async () => {
    mockApi.listCandidates.mockResolvedValue(
      WITH_GROUPS.map(({ group: _g, group_sub: _s, scorecard_at: _a, ...row }: any) => row),
    );
    renderPage('/candidates?scored=7d');
    await screen.findByText('Ines Inprocess');
    expect(barTotal()).toBe(9);
    expect(figures().reduce((a, b) => a + b, 0)).toBe(9);
    // Worked out: Hal (screened, advance) reads Select without Ashby's word; Ada (stored advanced) Advanced.
    expect(Number(groupFigure('advanced'))).toBe(1);
    expect(Number(groupFigure('hired'))).toBe(0);
    expect(screen.getByText(/Scorecard date filter is not applied/)).toBeInTheDocument();
    expect(names()).toHaveLength(9);
  });

  it('keeps "(dialed N)" on an In process badge', async () => {
    mockApi.listCandidates.mockResolvedValue([cand('c1', 'Dia Dialled', { status: 'queued', dial_count: 2, group: 'in_process', group_sub: null })]);
    renderPage();
    expect(await screen.findByText('In process (dialed 2)')).toBeInTheDocument();
  });
});
