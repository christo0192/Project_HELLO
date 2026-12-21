/**
 * CandidatesPage: the one "Filters" button beside the Review control (owner-approved picture "Filter A",
 * 2026-12-10). The chip rows moved into its panel; what they did did not change. A tick applies at once,
 * OR within a group, AND across groups, the URL is the one it always was, and an "Active filters" line
 * under the toolbar shows each choice (the review choice too) as a removable chip.
 *
 * Every name, email and id here is made up.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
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

let navigate: NavigateFunction = () => {};
function Probe() {
  navigate = useNavigate();
  return <output data-testid="location">{useLocation().search}</output>;
}

function renderPage(entry: string | string[] = '/candidates') {
  const entries = Array.isArray(entry) ? entry : [entry];
  return render(
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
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
  it('ends the toolbar line, beside the search and the other controls, with the Review control under it, and no chip row is left on the page', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    const filterRow = document.querySelector('[data-filter-row]') as HTMLElement;
    expect(within(filterRow).getByRole('searchbox', { name: 'Search candidates' })).toBeInTheDocument();
    expect(within(filterRow).getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-expanded', 'false');
    expect(filterRow.lastElementChild).toBe(within(filterRow).getByRole('button', { name: 'Filters' }));
    expect(screen.getByRole('group', { name: /filter by review mark/i })).toBeInTheDocument();
    // The old chip rows and the recommendation bar are not on the page while the panel is closed.
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Filter by status' })).toBeNull();
    expect(screen.queryByText(/with a recommendation\./)).toBeNull();
    // One bar: the colour bar of the eight groups (2026-12-16). The Pipeline-by-role chart (its own read,
    // `[data-role-pipeline]`) may or may not have answered by now; no recommendation bar is on the page.
    const tracks = Array.from(document.querySelectorAll('[data-pipeline-track]')).filter((el) => !el.closest('[data-role-pipeline]'));
    expect(tracks).toHaveLength(0);
    expect(document.querySelectorAll('[data-group-track]')).toHaveLength(1);
    // No Active filters line until something is active.
    expect(document.querySelector('[data-active-filters]')).toBeNull();
  });

  it('offers the eight groups under Status, with the bar names and order, then the right column', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    const panel = openFilters();
    const status = within(panel).getByRole('group', { name: 'Status' });
    expect(within(status).getAllByRole('checkbox').map((box) => box.getAttribute('data-filter-option')))
      .toEqual(['in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired']);
    expect(within(status).getAllByRole('checkbox').map((box) => box.closest('label')?.textContent))
      .toEqual(['In process1', 'Select1', 'Borderline0', 'Reject1', 'No response0', 'Disconnected0', 'Advanced1', 'Hired0']);
    expect(within(panel).getByRole('group', { name: 'AI recommendation' })).toBeInTheDocument();
    expect(within(panel).getByText('Of 3 with a recommendation.')).toBeInTheDocument();
    // No row carries an intake type or a resume review: those groups are not offered.
    expect(within(panel).queryByRole('group', { name: 'Intake' })).toBeNull();
    expect(within(panel).queryByRole('group', { name: 'Resume' })).toBeNull();
  });

  it('ORs within a group and ANDs across groups, applying each tick at once', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    tick('Status', /^Select/);
    await waitFor(() => expect(names()).toEqual(['Avery Example']));
    tick('Status', /^Reject/);
    await waitFor(() => expect(names().sort()).toEqual(['Avery Example', 'Blake Example']));
    tick('AI recommendation', /^Select/);
    await waitFor(() => expect(names().sort()).toEqual(['Avery Example']));
    // The panel stayed open throughout: there is no Apply step.
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
    // The same encoding the chips wrote: the list joined by a comma, escaped by URLSearchParams.
    expect(location()).toBe('?recommendation=advance&group=select%2Creject');
    closeFilters();
    expect(filtersButton()).toHaveAccessibleName('Filters, 3 active');
  });

  it('shows the choices as removable chips, the review choice included, and removes one', async () => {
    renderPage('/candidates?status=screened&recommendation=advance&review=not_reviewed');
    await waitFor(() => expect(names()).toEqual(['Avery Example']));
    const line = document.querySelector('[data-active-filters]') as HTMLElement;
    expect(within(line).getByText('Active filters:')).toBeInTheDocument();
    for (const name of ['Remove filter: Review, Not reviewed', 'Remove filter Status: Screened', 'Remove filter Rec: Select']) {
      expect(within(line).getByRole('button', { name })).toBeInTheDocument();
    }
    // The review chip shows the picture's words; its button still says the group.
    expect(within(line).getByText('Not reviewed')).toBeInTheDocument();
    // The bubble counts what the panel holds; the review choice is the Review control's.
    expect(filtersButton()).toHaveAccessibleName('Filters, 2 active');
    fireEvent.click(within(line).getByRole('button', { name: 'Remove filter Status: Screened' }));
    await waitFor(() => expect(location()).toBe('?recommendation=advance&review=not_reviewed'));
    expect(names().sort()).toEqual(['Avery Example', 'Casey Example']);
    expect(filtersButton()).toHaveAccessibleName('Filters, 1 active');
  });

  it('keeps the keyboard on the line when a chip goes, then on the Filters button', async () => {
    renderPage('/candidates?status=screened&recommendation=advance&review=not_reviewed');
    await waitFor(() => expect(names()).toEqual(['Avery Example']));
    const line = () => document.querySelector('[data-active-filters]') as HTMLElement;
    fireEvent.click(within(line()).getByRole('button', { name: 'Remove filter Status: Screened' }));
    expect(within(line()).getByRole('button', { name: 'Remove filter Rec: Select' })).toHaveFocus();
    fireEvent.click(within(line()).getByRole('button', { name: 'Remove filter Rec: Select' }));
    // The last chip left is the one before it.
    expect(within(line()).getByRole('button', { name: 'Remove filter: Review, Not reviewed' })).toHaveFocus();
    fireEvent.click(within(line()).getByRole('button', { name: 'Remove filter: Review, Not reviewed' }));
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
    fireEvent.click(within(openFilters()).getByRole('button', { name: 'Clear all filters in this panel' }));
    await waitFor(() => expect(location()).toBe('?review=not_reviewed&q=avery'));
    expect(within(filterGroup('Status')).getByRole('checkbox', { name: /^Select/ })).not.toBeChecked();
    closeFilters();
    expect(filtersButton()).toHaveAccessibleName('Filters');

    const line = document.querySelector('[data-active-filters]') as HTMLElement;
    fireEvent.click(within(line).getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(location()).toBe(''));
    expect(document.querySelector('[data-active-filters]')).toBeNull();
  });

  it('opens a deep link with the old parameters on the same rows, as status chips', async () => {
    renderPage('/candidates?status=screened,advanced&recommendation=advance');
    await waitFor(() => expect(names().sort()).toEqual(['Avery Example', 'Casey Example']));
    const line = document.querySelector('[data-active-filters]') as HTMLElement;
    expect(within(line).getByRole('button', { name: 'Remove filter Status: Screened' })).toBeInTheDocument();
    expect(within(line).getByRole('button', { name: 'Remove filter Status: Advanced' })).toBeInTheDocument();
    // A group deep link ticks its Status option.
    expect(within(filterGroup('Status')).getByRole('checkbox', { name: /^Select/ })).not.toBeChecked();
    expect(within(filterGroup('AI recommendation')).getByRole('checkbox', { name: /^Select/ })).toBeChecked();
    expect(within(filterGroup('AI recommendation')).getByRole('checkbox', { name: /^Reject/ })).not.toBeChecked();
  });
});

/** Presses made in one task: the second runs while the first navigation is still on its way. */
const together = (...presses: Array<() => void>) =>
  act(() => {
    for (const press of presses) press();
  });

describe('a chip × removes, never toggles', () => {
  it.each([
    ['status', '/candidates?status=screened&recommendation=advance', 'Remove filter Status: Screened', 'status='],
    ['recommendation', '/candidates?status=screened&recommendation=advance', 'Remove filter Rec: Select', 'recommendation='],
    ['intake', '/candidates?intake=phone_parsing&status=screened', 'Remove filter Intake: Phone parsing', 'intake='],
    ['resume', '/candidates?resume=needs_review&status=screened', 'Remove filter Resume needs review', 'resume='],
    ['review', '/candidates?review=not_reviewed&status=screened', 'Remove filter: Review, Not reviewed', 'review='],
  ])('two quick presses on the %s chip leave it off', async (_group, url, name, param) => {
    renderPage(url);
    const remove = await screen.findByRole('button', { name });
    together(
      () => remove.click(),
      () => remove.click(),
    );
    await waitFor(() => expect(location()).not.toContain(param));
    await act(async () => {});
    expect(location()).not.toContain(param);
    expect(screen.queryByRole('button', { name })).toBeNull();
  });
});

describe('every writer builds on the URL last asked for', () => {
  // By the word the option starts with, so the same test reads the panel before and after the names changed.
  const box = (name: string) =>
    within(within(openFilters()).getByRole('group', { name: 'Status' })).getByRole('checkbox', { name: new RegExp(`^${name}`) });

  it('a tick and a sort before the tick has landed keep each other', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    const screened = box('Select');
    const sort = within(screen.getByRole('columnheader', { name: /^Recommendation/ })).getByRole('button');
    together(
      () => screened.click(),
      () => sort.click(),
    );
    await waitFor(() => expect(location()).toContain('group=select'));
    expect(location()).toContain('sort=score');
  });

  it('a tick and the Review control before the tick has landed keep each other', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    const screened = box('Select');
    const review = within(screen.getByRole('group', { name: /filter by review mark/i })).getByRole('button', { name: /^Not reviewed/ });
    together(
      () => screened.click(),
      () => review.click(),
    );
    await waitFor(() => expect(location()).toBe('?review=not_reviewed&group=select'));
  });

  it('a search committing while a tick is on its way keeps the tick', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPage();
      await screen.findByText('Avery Example');
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search candidates' }), { target: { value: 'ex' } });
      const screened = box('Select');
      together(
        () => screened.click(),
        () => vi.advanceTimersByTime(1000),
      );
      await waitFor(() => expect(location()).toBe('?group=select&q=ex'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('Back while a tick is on its way wins, and the next tick does not bring the first one back', async () => {
    // Two earlier entries with this same address. The tick pushes a third; going back over it lands on
    // a different entry with the same URL, as a browser's Back does (a new location every time).
    renderPage(['/candidates', '/candidates']);
    await screen.findByText('Avery Example');
    const screened = box('Select');
    together(
      () => screened.click(),
      () => void navigate(-2),
    );
    await waitFor(() => expect(location()).toBe(''));
    expect(screen.getByRole('heading', { name: /^All candidates/ })).toHaveTextContent(/All candidates\s*4$/);
    expect(box('Select')).not.toBeChecked();
    fireEvent.click(box('Advanced'));
    await waitFor(() => expect(location()).toBe('?group=advanced'));
    expect(box('Select')).not.toBeChecked();
  });
});

describe('for a screen reader and the keyboard', () => {
  it('names each option by its word and describes it by its count', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    const select = within(filterGroup('Status')).getByRole('checkbox', { name: 'Select' });
    expect(select).toHaveAccessibleDescription('1 candidate');
  });

  it('announces the result count after a tick, with no search typed', async () => {
    renderPage();
    await screen.findByText('Avery Example');
    const live = document.querySelector('[data-search-status]')!;
    expect(live.textContent).toBe('');
    tick('Status', /^Select/);
    await waitFor(() => expect(live.textContent).toBe('1 candidate matches'));
    tick('Status', /^Advanced/);
    await waitFor(() => expect(live.textContent).toBe('2 candidates match'));
  });

  it('unticking a Disconnected reason with nobody in it keeps its row, and focus on it, while the panel is open', async () => {
    renderPage('/candidates?status=wrong_number');
    await screen.findByText('No candidates match these filters');
    const wrong = within(filterGroup('Disconnected, by reason')).getByRole('checkbox', { name: 'Wrong number' });
    expect(wrong).toBeChecked();
    wrong.focus();
    fireEvent.click(wrong);
    await waitFor(() => expect(location()).toBe(''));
    const still = within(filterGroup('Disconnected, by reason')).getByRole('checkbox', { name: 'Wrong number' });
    expect(still).not.toBeChecked();
    expect(still).toHaveFocus();
  });

  it.each([
    ['Clear all on the line', 'Clear all', () => filtersButton()],
    ['the role chip', 'Remove filter Role: Advisor Example', () => screen.getByRole('button', { name: 'Remove filter Status: Screened' })],
  ])('%s with a role in it: focus comes back once the list has reloaded', async (_how, name, after) => {
    mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'role-1', title: 'Advisor Example', has_ashby_mapping: true }]);
    let release: () => void = () => {};
    mockApi.listCandidates
      .mockResolvedValueOnce(ROWS)
      .mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(ROWS))));
    renderPage('/candidates?role=role-1&status=screened');
    await waitFor(() => expect(names()).toEqual(['Avery Example', 'Blake Example']));
    const line = document.querySelector('[data-active-filters]') as HTMLElement;
    fireEvent.click(within(line).getByRole('button', { name }));
    // The cleared role reloads the list, and the row goes away for a moment.
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Filters/ })).toBeNull());
    await act(async () => {
      release();
    });
    await waitFor(() => expect(after()).toHaveFocus());
  });
});
