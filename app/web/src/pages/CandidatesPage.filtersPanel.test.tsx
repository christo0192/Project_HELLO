/**
 * CandidatesPage: the one "Filters" button beside the Review control (owner-approved picture "Filter A",
 * 2026-12-10). The chip rows moved into its panel; what they did did not change. A tick applies at once,
 * OR within a group, AND across groups, the URL is the one it always was, and an "Active filters" line
 * under the toolbar shows each choice (the review choice too) as a removable chip.
 *
 * Every name, email and id here is made up.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockRole } from '../test/helpers';
import { funnelTotals } from '../test/funnel';
import { closeFilters, filterGroup, filtersButton, openFilters } from '../test/candidateFilters';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  getScreeningFunnel: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    listCandidates: (...args: any[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: any[]) => mockApi.listCandidateAshbyJobs(...args),
    getScreeningFunnel: (...args: any[]) => mockApi.getScreeningFunnel(...args),
    uploadResume: vi.fn(),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
  },
  ApiError: class extends Error {},
}));

const row = (
  id: string,
  name: string,
  status: string,
  recommendation: 'advance' | 'hold' | 'reject' | null,
  review: 'reviewed' | 'not_reviewed' | null,
) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  status,
  latest_recommendation: recommendation,
  latest_score: recommendation ? 70 : null,
  review_state: review,
  reviewed_at: review === 'reviewed' ? '2026-12-10T09:00:00.000Z' : null,
  reviewed_by: review === 'reviewed' ? 'user-reviewer-0000-0000-000000000001' : null,
});

const ROWS = [
  row('c1', 'Avery Example', 'screened', 'advance', 'not_reviewed'),
  row('c2', 'Blake Example', 'screened', 'reject', 'reviewed'),
  row('c3', 'Casey Example', 'advanced', 'advance', 'not_reviewed'),
  row('c4', 'Devon Example', 'new', null, null),
];

function Probe() {
  return <output data-testid="location">{useLocation().search}</output>;
}

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/candidates" element={<><CandidatesPage /><Probe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

const names = () =>
  screen.queryAllByRole('link')
    .filter((link) => /^\/candidates\/c\d$/.test(link.getAttribute('href') ?? ''))
    .map((link) => link.textContent);
const location = () => screen.getByTestId('location').textContent;
const tick = (group: Parameters<typeof filterGroup>[0], name: RegExp) =>
  fireEvent.click(within(filterGroup(group)).getByRole('checkbox', { name }));

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'role-1', title: 'Advisor Example' }]);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: 4 }) });
  mockApi.listCandidates.mockResolvedValue(ROWS);
});

describe('the Filters button', () => {
  it('sits in the row with the Review control, and no chip row is left on the page', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    const filterRow = document.querySelector('[data-filter-row]') as HTMLElement;
    expect(within(filterRow).getByRole('group', { name: /filter by review mark/i })).toBeInTheDocument();
    expect(within(filterRow).getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-expanded', 'false');
    // The old chip rows and the recommendation bar are not on the page while the panel is closed.
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Filter by status' })).toBeNull();
    expect(screen.queryByText(/with a recommendation\./)).toBeNull();
    expect(document.querySelectorAll('[data-pipeline-track]')).toHaveLength(1);
    // No Active filters line until something is active.
    expect(document.querySelector('[data-active-filters]')).toBeNull();
  });

  it('offers the four Stage groups with the headings the owner saw, then the right column', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    const panel = openFilters();
    const stage = within(panel).getByRole('group', { name: 'Stage' });
    // "Ended" holds Rejected and Consent declined, always offered; the others have options here.
    for (const heading of ['In progress', 'Ready', 'Needs a look', 'Ended']) {
      expect(within(stage).getByRole('group', { name: heading })).toBeInTheDocument();
    }
    expect(within(within(stage).getByRole('group', { name: 'Ready' })).getAllByRole('checkbox').map((box) => box.getAttribute('data-filter-option')))
      .toEqual(['screened', 'advanced']);
    expect(within(panel).getByRole('group', { name: 'AI recommendation' })).toBeInTheDocument();
    expect(within(panel).getByText('Of 3 with a recommendation.')).toBeInTheDocument();
    // No row carries an intake type or a resume review: those groups are not offered.
    expect(within(panel).queryByRole('group', { name: 'Intake' })).toBeNull();
    expect(within(panel).queryByRole('group', { name: 'Resume' })).toBeNull();
  });

  it('ORs within a group and ANDs across groups, applying each tick at once', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    tick('Stage', /^Screened/);
    await waitFor(() => expect(names()).toEqual(['Avery Example', 'Blake Example']));
    tick('Stage', /^Advanced/);
    await waitFor(() => expect(names().sort()).toEqual(['Avery Example', 'Blake Example', 'Casey Example']));
    tick('AI recommendation', /^Select/);
    await waitFor(() => expect(names().sort()).toEqual(['Avery Example', 'Casey Example']));
    // The panel stayed open throughout: there is no Apply step.
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
    // The same encoding the chips wrote: the list joined by a comma, escaped by URLSearchParams.
    expect(location()).toBe('?status=screened%2Cadvanced&recommendation=advance');
    closeFilters();
    expect(filtersButton()).toHaveAccessibleName('Filters, 3 active');
  });

  it('shows the choices as removable chips, the review choice included, and removes one', async () => {
    renderPage('/candidates?status=screened&recommendation=advance&review=not_reviewed');
    await waitFor(() => expect(names()).toEqual(['Avery Example']));
    const line = document.querySelector('[data-active-filters]') as HTMLElement;
    expect(within(line).getByText('Active filters:')).toBeInTheDocument();
    for (const chip of ['Not reviewed', 'Screened', 'Rec: Select']) {
      expect(within(line).getByRole('button', { name: `Remove filter ${chip}` })).toBeInTheDocument();
    }
    // The bubble counts what the panel holds; the review choice is the Review control's.
    expect(filtersButton()).toHaveAccessibleName('Filters, 2 active');
    fireEvent.click(within(line).getByRole('button', { name: 'Remove filter Screened' }));
    await waitFor(() => expect(location()).toBe('?recommendation=advance&review=not_reviewed'));
    expect(names().sort()).toEqual(['Avery Example', 'Casey Example']);
    expect(filtersButton()).toHaveAccessibleName('Filters, 1 active');
  });

  it('keeps the keyboard on the line when a chip goes, then on the Filters button', async () => {
    renderPage('/candidates?status=screened&recommendation=advance&review=not_reviewed');
    await waitFor(() => expect(names()).toEqual(['Avery Example']));
    const line = () => document.querySelector('[data-active-filters]') as HTMLElement;
    fireEvent.click(within(line()).getByRole('button', { name: 'Remove filter Screened' }));
    expect(within(line()).getByRole('button', { name: 'Remove filter Rec: Select' })).toHaveFocus();
    fireEvent.click(within(line()).getByRole('button', { name: 'Remove filter Rec: Select' }));
    // The last chip left is the one before it.
    expect(within(line()).getByRole('button', { name: 'Remove filter Not reviewed' })).toHaveFocus();
    fireEvent.click(within(line()).getByRole('button', { name: 'Remove filter Not reviewed' }));
    await waitFor(() => expect(location()).toBe(''));
    expect(filtersButton()).toHaveFocus();
  });

  it("the line's Clear all hands the keyboard to the Filters button", async () => {
    renderPage('/candidates?status=screened');
    await waitFor(() => expect(names()).toEqual(['Avery Example', 'Blake Example']));
    fireEvent.click(within(document.querySelector('[data-active-filters]') as HTMLElement).getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(location()).toBe(''));
    expect(filtersButton()).toHaveFocus();
  });

  it("the panel's Clear all clears what the panel holds; the line's Clear all clears everything", async () => {
    renderPage('/candidates?status=screened&recommendation=advance&review=not_reviewed&q=avery');
    await waitFor(() => expect(names()).toEqual(['Avery Example']));
    fireEvent.click(within(openFilters()).getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(location()).toBe('?review=not_reviewed&q=avery'));
    expect(within(filterGroup('Stage')).getByRole('checkbox', { name: /^Screened/ })).not.toBeChecked();
    closeFilters();
    expect(filtersButton()).toHaveAccessibleName('Filters');

    const line = document.querySelector('[data-active-filters]') as HTMLElement;
    fireEvent.click(within(line).getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(location()).toBe(''));
    expect(document.querySelector('[data-active-filters]')).toBeNull();
  });

  it('opens a deep link with the old parameters on the same rows, its options ticked', async () => {
    renderPage('/candidates?status=screened,advanced&recommendation=advance');
    await waitFor(() => expect(names().sort()).toEqual(['Avery Example', 'Casey Example']));
    expect(within(filterGroup('Stage')).getByRole('checkbox', { name: /^Screened/ })).toBeChecked();
    expect(within(filterGroup('Stage')).getByRole('checkbox', { name: /^Advanced/ })).toBeChecked();
    expect(within(filterGroup('AI recommendation')).getByRole('checkbox', { name: /^Select/ })).toBeChecked();
    expect(within(filterGroup('AI recommendation')).getByRole('checkbox', { name: /^Reject/ })).not.toBeChecked();
  });
});
