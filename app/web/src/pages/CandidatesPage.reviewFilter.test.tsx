/**
 * CandidatesPage — "Review: All / Not reviewed / Reviewed" (0171).
 *
 * One always-visible row under the toolbar, with counts, filters the loaded rows client-side on each
 * candidate's latest phone screening, lives in the URL (`?review=`) and AND-s with every other filter. A
 * "Review" column (owner, 2026-12-11, Variant 1) says each row's state: ✓ Reviewed, Not reviewed, or "—";
 * no tick beside the name any more. An API that does not answer review states (no `review_state` on the
 * rows) shows no control and no column, and a `review` in the URL then filters nothing.
 *
 * Every name, email and id here is made up.
 */
import { render, screen, within, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import userEvent from '@testing-library/user-event';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockRole } from '../test/helpers';
import { funnelTotals } from '../test/funnel';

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

const REVIEWER = 'user-reviewer-0000-0000-000000000001';

const cand = (id: string, name: string, state: 'reviewed' | 'not_reviewed' | null, status = 'screened') => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  status,
  review_state: state,
  reviewed_at: state === 'reviewed' ? '2026-12-10T09:00:00.000Z' : null,
  reviewed_by: state === 'reviewed' ? REVIEWER : null,
});

const ROWS = [
  cand('c1', 'Avery Example', 'reviewed'),
  cand('c2', 'Blake Example', 'not_reviewed'),
  cand('c3', 'Casey Example', 'not_reviewed'),
  cand('c4', 'Devon Example', null, 'queued'),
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

const reviewControl = () => screen.getByRole('group', { name: /filter by review mark/i });
const names = () =>
  screen.queryAllByRole('link')
    .filter((link) => /^\/candidates\/c\d$/.test(link.getAttribute('href') ?? ''))
    .map((link) => link.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'role-1', title: 'Advisor Example' }]);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: 4 }) });
});

describe('the review filter', () => {
  it('shows one row with the three choices and their counts', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    const control = await waitFor(reviewControl);
    const buttons = within(control).getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(['All4', 'Not reviewed2', 'Reviewed1']);
    expect(within(control).getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Review:')).toBeInTheDocument();
  });

  it('shows only the not reviewed rows in one press, and puts the choice in the URL', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await userEvent.click(within(await waitFor(reviewControl)).getByRole('button', { name: /^Not reviewed/ }));
    await waitFor(() => expect(names()).toEqual(['Blake Example', 'Casey Example']));
    expect(screen.getByTestId('location').textContent).toContain('review=not_reviewed');
  });

  it('opens on a link\'s choice, and AND-s it with the search', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage('/candidates?review=not_reviewed&q=casey');
    await waitFor(() => expect(names()).toEqual(['Casey Example']));
    // The counts follow the other filters and the search.
    expect(within(reviewControl()).getAllByRole('button').map((button) => button.textContent)).toEqual(['All1', 'Not reviewed1', 'Reviewed0']);
  });

  it('leaves a candidate with nothing to review out of both choices', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage('/candidates?review=reviewed');
    await waitFor(() => expect(names()).toEqual(['Avery Example']));
  });

});

/** The header texts, in order. A sortable header's text is its button's label plus its description. */
const headers = () =>
  Array.from(screen.getByRole('table').querySelectorAll('thead th')).map((th) => th.textContent ?? '');

/** Each row's cell under the header that starts with `name`, keyed by the candidate's name. */
function column(name: string): Record<string, Element> {
  const index = headers().findIndex((text) => text.startsWith(name));
  if (index < 0) throw new Error(`no "${name}" column in [${headers().join(', ')}]`);
  const out: Record<string, Element> = {};
  for (const row of Array.from(screen.getByRole('table').querySelectorAll('tbody tr'))) {
    out[row.querySelector('a')?.textContent ?? ''] = row.querySelectorAll('td')[index]!;
  }
  return out;
}

describe('the Review column (Variant 1)', () => {
  it('is a real column headed "Review", right after Recommendation and before Waiting', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await waitFor(reviewControl);
    expect(screen.getByRole('columnheader', { name: 'Review' })).toBeInTheDocument();
    const order = headers();
    const review = order.indexOf('Review');
    expect(order[review - 1]).toMatch(/^Recommendation/);
    expect(order[review + 1]).toMatch(/^Waiting/);
    // Status only: no sort button in its header.
    expect(within(screen.getByRole('columnheader', { name: 'Review' })).queryByRole('button')).toBeNull();
  });

  it('says each state: a quiet ticked Reviewed with who and when, Not reviewed, and a dash', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await waitFor(reviewControl);
    const cells = column('Review');

    const reviewed = cells['Avery Example']!.querySelector('[data-reviewed-tick]')!;
    expect(reviewed).not.toBeNull();
    expect(reviewed.getAttribute('title')).toMatch(/^Reviewed by Reviewer user · /);
    // The word is the state; the tick is decorative.
    expect(reviewed.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(within(cells['Avery Example'] as HTMLElement).getByText(/^Reviewed by Reviewer user · /)).toHaveClass('sr-only');

    for (const name of ['Blake Example', 'Casey Example']) {
      expect(cells[name]!.textContent).toBe('Not reviewed');
      expect(cells[name]!.querySelector('[data-reviewed-tick]')).toBeNull();
    }

    const none = cells['Devon Example'] as HTMLElement;
    expect(within(none).getByText('—')).toHaveAttribute('aria-hidden', 'true');
    expect(within(none).getByText('Nothing to review yet')).toHaveClass('sr-only');
  });

  it('still ticks a reviewed row whose who-and-when the API left out', async () => {
    mockApi.listCandidates.mockResolvedValue([{ ...ROWS[0], reviewed_at: null, reviewed_by: null }, ROWS[1]]);
    renderPage();
    await waitFor(reviewControl);
    const cell = column('Review')['Avery Example']!;
    expect(cell.querySelector('[data-reviewed-tick]')).not.toBeNull();
    expect(cell.textContent).toBe('Reviewed');
  });

  it('puts no tick beside the name: the column replaces it, so a row is marked once', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await waitFor(reviewControl);
    expect(document.querySelectorAll('[data-reviewed-tick]')).toHaveLength(1);
    expect(column('Name')['Avery Example']!.querySelector('[data-reviewed-tick]')).toBeNull();
    expect(column('Name')['Avery Example']!.textContent).not.toContain('Reviewed');
  });
});

describe('on a window narrower than the Review column needs', () => {
  /** A window whose width does or does not meet `(min-width: 1060px)`. */
  function windowWide(wide: boolean) {
    const calls: string[] = [];
    vi.stubGlobal('matchMedia', (query: string) => {
      calls.push(query);
      return { matches: query === '(min-width: 1060px)' ? wide : false, media: query, addEventListener() {}, removeEventListener() {} };
    });
    return calls;
  }

  afterEach(() => vi.unstubAllGlobals());

  it('says the state on a line under the Status badge instead of in a column', async () => {
    const calls = windowWide(false);
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await waitFor(reviewControl);
    expect(calls).toContain('(min-width: 1060px)');
    expect(screen.queryByRole('columnheader', { name: 'Review' })).toBeNull();
    const status = column('Status');
    expect(status['Avery Example']!.querySelector('[data-reviewed-tick]')).not.toBeNull();
    expect(status['Blake Example']!.textContent).toContain('Not reviewed');
    // Nothing to review: no line at all, as drawn.
    expect(status['Devon Example']!.querySelector('[data-review-state]')).toBeNull();
    // Still one mark per row.
    expect(document.querySelectorAll('[data-reviewed-tick]')).toHaveLength(1);
  });

  it('keeps the column, and no line under Status, on a window wide enough', async () => {
    windowWide(true);
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await waitFor(reviewControl);
    expect(screen.getByRole('columnheader', { name: 'Review' })).toBeInTheDocument();
    expect(column('Status')['Blake Example']!.textContent).not.toContain('Not reviewed');
  });
});

describe('against an API that does not answer review states', () => {
  it('shows no review control, no Review column, no tick, and filters nothing for a review in the URL', async () => {
    const older = ROWS.map(({ review_state: _s, reviewed_at: _a, reviewed_by: _b, ...row }) => row);
    mockApi.listCandidates.mockResolvedValue(older);
    renderPage('/candidates?review=not_reviewed');
    await waitFor(() => expect(names()).toHaveLength(4));
    expect(screen.queryByRole('group', { name: /filter by review mark/i })).toBeNull();
    // A column of dashes would claim "nothing to review" for rows the API simply did not answer.
    expect(screen.queryByRole('columnheader', { name: 'Review' })).toBeNull();
    expect(document.querySelectorAll('[data-reviewed-tick]')).toHaveLength(0);
  });
});
