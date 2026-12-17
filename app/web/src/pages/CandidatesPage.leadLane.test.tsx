/**
 * CandidatesPage — warm and cold leads (owner, 2026-12-17; migration 0218), on the legacy list.
 *
 * - "All leads", "Warm · Hello Christy" and "Cold · New Lead" above the colour bar, each with its count.
 * - One choice at a time, in the address (`?lead=`); the bar and the list re-base on it, and the eight
 *   still add up to the bar's total. The same choice in the Filters panel ("Lead type") and as a chip.
 * - Every row with a lane says "Warm" or "Cold" in words; a row with none says nothing.
 * - Rows from an API without the lane: no control, and a `lead` in the address is said not to apply.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockRole } from '../test/helpers';
import { EMPTY_FUNNEL_TOTALS } from '../test/funnel';
import { closeFilters, groupFigure, openFilters } from '../test/candidateFilters';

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

const cand = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  role_id: 'r1',
  status: 'new',
  created_at: new Date().toISOString(),
  group: 'in_process',
  group_sub: null,
  scorecard_at: null,
  ...extra,
});

const ROWS = [
  cand('c1', 'Wendy Warm', { lead_lane: 'warm' }),
  cand('c2', 'Walt Warm', { lead_lane: 'warm', status: 'screened', latest_recommendation: 'advance', group: 'select' }),
  cand('c3', 'Cora Cold', { lead_lane: 'cold' }),
  cand('c4', 'Cole Cold', { lead_lane: 'cold', status: 'rejected', latest_recommendation: 'reject', group: 'reject' }),
  cand('c5', 'Cy Cold', { lead_lane: 'cold' }),
  cand('c6', 'Nola Nolane', { lead_lane: null }),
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

const control = () => screen.getByRole('group', { name: /^Lead type: filter by warm or cold lead/ });
const option = (name: RegExp) => within(control()).getByRole('button', { name });
const names = () => Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map((row) => row.querySelector('a')?.textContent ?? '');
const barTotal = () => Number(document.querySelector('[data-group-total] span')?.textContent?.replace(/[,+]/g, ''));
const GROUPS = ['in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired'];
const eight = () => GROUPS.map((g) => Number(groupFigure(g) ?? 0)).reduce((a, b) => a + b, 0);

describe('CandidatesPage lead type', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'r1', title: 'Sales Advisor' }]);
    mockApi.listCandidates.mockResolvedValue(ROWS);
    mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
  });

  it('shows the three choices with their counts, and a Warm / Cold word on each row with a lane', async () => {
    renderPage();
    await screen.findByText('Wendy Warm');
    expect(option(/^All leads\s*6$/)).toHaveAttribute('aria-pressed', 'true');
    expect(option(/^Warm · Hello Christy\s*2$/)).toHaveAttribute('aria-pressed', 'false');
    expect(option(/^Cold · New Lead\s*3$/)).toBeInTheDocument();
    const lanes = Array.from(document.querySelectorAll('tbody [data-lead-lane]')).map((el) => el.textContent);
    expect(lanes.sort()).toEqual(['Cold lead', 'Cold lead', 'Cold lead', 'Warm lead', 'Warm lead']);
    const nola = screen.getByText('Nola Nolane').closest('tr')!;
    expect(nola.querySelector('[data-lead-lane]')).toBeNull();
  });

  it('one choice at a time, in the address; the bar and the list re-base on it; a chip takes it off', async () => {
    renderPage();
    await screen.findByText('Wendy Warm');
    fireEvent.click(option(/^Cold · New Lead/));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('lead=cold'));
    expect(option(/^Cold · New Lead\s*3$/)).toHaveAttribute('aria-pressed', 'true');
    expect(option(/^All leads\s*6$/)).toHaveAttribute('aria-pressed', 'false');
    expect(names().sort()).toEqual(['Cole Cold', 'Cora Cold', 'Cy Cold']);
    expect(barTotal()).toBe(3);
    expect(eight()).toBe(3);
    fireEvent.click(option(/^Warm · Hello Christy/));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('lead=warm'));
    expect(screen.getByTestId('location')).not.toHaveTextContent('cold');
    expect(names().sort()).toEqual(['Walt Warm', 'Wendy Warm']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Lead type: Warm · Hello Christy' }));
    await waitFor(() => expect(screen.getByTestId('location')).not.toHaveTextContent('lead='));
    expect(names()).toHaveLength(6);
  });

  it('a link with ?lead= opens on that choice; the Filters panel holds the same choice as radio buttons', async () => {
    renderPage('/candidates?lead=warm');
    await screen.findByText('Wendy Warm');
    expect(option(/^Warm · Hello Christy\s*2$/)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Cora Cold')).not.toBeInTheDocument();
    const panel = openFilters();
    const group = within(panel).getByRole('group', { name: 'Lead type' });
    expect(within(group).getByRole('radio', { name: 'Warm · Hello Christy' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'Cold · New Lead' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('lead=cold'));
    expect(within(group).getByRole('radio', { name: 'Warm · Hello Christy' })).not.toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'All leads' }));
    await waitFor(() => expect(screen.getByTestId('location')).not.toHaveTextContent('lead='));
    closeFilters();
  });

  it('rows without the lane (an older API): no control, no word, and a ?lead= is said not to apply', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS.map((row) => {
      const { lead_lane: _l, ...rest } = row as Record<string, unknown>;
      return rest;
    }));
    renderPage('/candidates?lead=cold');
    await screen.findByText('Wendy Warm');
    expect(screen.queryByRole('group', { name: /^Lead type/ })).not.toBeInTheDocument();
    expect(document.querySelector('tbody [data-lead-lane]')).toBeNull();
    expect(names()).toHaveLength(6);
    expect(document.querySelector('[data-lead-unavailable]')).toHaveTextContent('Lead types are not available right now');
  });
});
