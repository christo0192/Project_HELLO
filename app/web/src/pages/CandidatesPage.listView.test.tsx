/**
 * The list as a place: page, size and sort live in the URL, Back returns to
 * them, shells being read step aside for named people, and every verdict is the
 * shared mark.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import { filterGroup } from '../test/candidateFilters';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CandidatesPage } from './CandidatesPage';
import { pickOption } from '../components/design/__tests__/helpers';
import { mockCandidate, mockRole } from '../test/helpers';
import { EMPTY_FUNNEL_TOTALS } from '../test/funnel';
import { formatRecentDay } from '../components/charts/dates';
import { formatDateTime } from '../lib/datetime';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  uploadResume: vi.fn(),
  getScreeningFunnel: vi.fn(),
};

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    api: new Proxy({}, { get: (_t, prop: string) => (mockApi as Record<string, unknown>)[prop] }),
  };
});

const row = (i: number, extra: object = {}) => ({
  ...mockCandidate,
  id: `c-${i}`,
  name: `Person ${i}`,
  email: `person${i}@example.com`,
  created_at: new Date(Date.UTC(2026, 9, 1 + i)).toISOString(),
  ...extra,
});

function Where() {
  const { search, state } = useLocation();
  return (
    <>
      <span data-testid="search">{search}</span>
      <span data-testid="state">{JSON.stringify(state)}</span>
    </>
  );
}

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <CandidatesPage />
      <Where />
    </MemoryRouter>,
  );
}

const names = () =>
  within(screen.getByRole('table'))
    .getAllByRole('link')
    .map((link) => link.textContent ?? '')
    .filter((text) => !/^(Review|Start screening)/.test(text));

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue([mockRole]);
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
  mockApi.listCandidates.mockResolvedValue(Array.from({ length: 25 }, (_, i) => row(i)));
});

describe('page and size in the URL', () => {
  it('opens on the page the URL names', async () => {
    renderPage('/candidates?page=3');
    await screen.findByText('Person 20');
    expect(screen.getByRole('navigation', { name: 'candidates pagination' })).toHaveTextContent(/21–25/);
  });

  it('writes the next page to the URL', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Person 0');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?page=2'));
    expect(screen.getByText('Person 10')).toBeInTheDocument();
  });

  it('writes the size, goes back to page 1 and keeps the filters', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?status=new&page=2');
    await screen.findByText('Person 10');
    await pickOption(user, /^Rows per page/, '25');
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?status=new&size=25'));
  });

  // Exact, not `toHaveTextContent`: that is a substring match, and the page this
  // has to drop would sit after the part it matches.
  const searchIs = (search: string) =>
    waitFor(() => expect(screen.getByTestId('search').textContent).toBe(search));

  it('keeps the size and drops the page when a filter changes', async () => {
    const user = userEvent.setup();
    mockApi.listCandidates.mockResolvedValue(Array.from({ length: 60 }, (_, i) => row(i)));
    renderPage('/candidates?size=25&page=2');
    await screen.findByText('Person 25');
    await user.click(within(filterGroup('Status')).getByRole('checkbox', { name: /^In process/ }));
    await searchIs('?group=in_process&size=25');
  });

  it('keeps the size and drops the page when the sort changes', async () => {
    const user = userEvent.setup();
    mockApi.listCandidates.mockResolvedValue(Array.from({ length: 60 }, (_, i) => row(i)));
    renderPage('/candidates?size=25&page=2');
    await screen.findByText('Person 25');
    await user.click(within(screen.getByRole('columnheader', { name: /^Recommendation/ })).getByRole('button'));
    await searchIs('?sort=score&size=25');
  });

  it('keeps a size chosen on this page when a filter changes next', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Person 0');
    await pickOption(user, /^Rows per page/, '25');
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?size=25'));
    await user.click(within(filterGroup('Status')).getByRole('checkbox', { name: /^In process/ }));
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?group=in_process&size=25'));
  });

  it('ignores a page or size it cannot honour', async () => {
    renderPage('/candidates?page=-2&size=7');
    await screen.findByText('Person 0');
    expect(screen.getByRole('navigation', { name: 'candidates pagination' })).toHaveTextContent(/1–10/);
  });
});

describe('the way back', () => {
  it('hands every candidate link the address of the list', async () => {
    renderPage('/candidates?status=new&page=2');
    const link = await screen.findByRole('link', { name: 'Person 10' });
    await userEvent.setup().click(link);
    await waitFor(() =>
      // The queue for "Next not reviewed" travels with it: none here, the rows carry no review states.
      expect(screen.getByTestId('state').textContent).toBe(JSON.stringify({ listSearch: '?status=new&page=2', reviewQueue: null })),
    );
  });

  it('hands the Review button it too: that is the main way into a screened candidate', async () => {
    mockApi.listCandidates.mockResolvedValue([row(1, { status: 'screened' })]);
    renderPage('/candidates?status=screened&sort=score');
    const link = await screen.findByRole('link', { name: /^Review\s*, Person 1$/ });
    await userEvent.setup().click(link);
    await waitFor(() =>
      expect(screen.getByTestId('state').textContent).toBe(
        JSON.stringify({ listSearch: '?status=screened&sort=score', reviewQueue: null }),
      ),
    );
  });
});

describe('sorting', () => {
  beforeEach(() => {
    mockApi.listCandidates.mockResolvedValue([
      row(1, { status: 'screened', latest_score: 40, latest_recommendation: 'reject' }),
      row(2, { status: 'screened', latest_score: 90, latest_recommendation: 'advance' }),
      row(3, { status: 'new', latest_score: null, latest_recommendation: null }),
      row(4, { status: 'screened', latest_score: 60, latest_recommendation: 'hold' }),
    ]);
  });

  const header = (name: RegExp) => screen.getByRole('columnheader', { name });

  it('sorts by score, highest first, with the unscored last, and says so', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Person 1');
    expect(header(/^Recommendation/)).toHaveAttribute('aria-sort', 'none');
    await user.click(within(header(/^Recommendation/)).getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?sort=score'));
    expect(header(/^Recommendation/)).toHaveAttribute('aria-sort', 'descending');
    expect(names()).toEqual(['Person 2', 'Person 4', 'Person 1', 'Person 3']);
  });

  it('flips on the second press and hands the order back on the third', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?sort=score');
    await screen.findByText('Person 1');
    await user.click(within(header(/^Recommendation/)).getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?sort=score&dir=asc'));
    expect(names()).toEqual(['Person 1', 'Person 4', 'Person 2', 'Person 3']);
    await user.click(within(header(/^Recommendation/)).getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('search')).toBeEmptyDOMElement());
    expect(header(/^Recommendation/)).toHaveAttribute('aria-sort', 'none');
  });

  describe('by the date added', () => {
    // As the API sends them: newest first. Person 1 was added first (row() dates rise with i).
    const apiOrder = () => [4, 3, 2, 1].map((i) => row(i, { status: i === 2 ? 'rejected' : 'screened' }));
    const search = () => screen.getByTestId('search');

    it('is headed Date, says what it orders by, and starts unsorted', async () => {
      mockApi.listCandidates.mockResolvedValue(apiOrder());
      renderPage();
      await screen.findByText('Person 1');
      // jsdom puts a space before the hidden ", added to …" that a browser does not: "Date, added to Hello Christy".
      const name = /^Date ?, added to Hello Christy$/;
      expect(screen.getByRole('columnheader', { name })).toHaveAttribute('aria-sort', 'none');
      expect(within(header(/^Date/)).getByRole('button', { name })).toBeInTheDocument();
      expect(screen.queryByRole('columnheader', { name: /^Waiting/ })).toBeNull();
      expect(names()).toEqual(['Person 4', 'Person 3', 'Person 2', 'Person 1']);
    });

    it('orders oldest first on the first press, newest first on the second, and hands the order back on the third', async () => {
      mockApi.listCandidates.mockResolvedValue(apiOrder());
      const user = userEvent.setup();
      renderPage();
      await screen.findByText('Person 1');
      await user.click(within(header(/^Date/)).getByRole('button'));
      await waitFor(() => expect(search().textContent).toBe('?sort=date&dir=asc'));
      expect(header(/^Date/)).toHaveAttribute('aria-sort', 'ascending');
      expect(within(header(/^Date/)).getByRole('button')).toHaveTextContent('↑');
      // A settled candidate (Person 2, rejected) has a date too, and sorts in among the rest.
      expect(names()).toEqual(['Person 1', 'Person 2', 'Person 3', 'Person 4']);
      await user.click(within(header(/^Date/)).getByRole('button'));
      await waitFor(() => expect(search().textContent).toBe('?sort=date'));
      expect(header(/^Date/)).toHaveAttribute('aria-sort', 'descending');
      expect(within(header(/^Date/)).getByRole('button')).toHaveTextContent('↓');
      expect(names()).toEqual(['Person 4', 'Person 3', 'Person 2', 'Person 1']);
      await user.click(within(header(/^Date/)).getByRole('button'));
      await waitFor(() => expect(search()).toBeEmptyDOMElement());
      expect(header(/^Date/)).toHaveAttribute('aria-sort', 'none');
    });

    it('opens ?sort=date newest first, and ?sort=date&dir=asc oldest first', async () => {
      mockApi.listCandidates.mockResolvedValue([row(2), row(4), row(1), row(3)]);
      const view = renderPage('/candidates?sort=date');
      await screen.findByText('Person 1');
      expect(header(/^Date/)).toHaveAttribute('aria-sort', 'descending');
      expect(names()).toEqual(['Person 4', 'Person 3', 'Person 2', 'Person 1']);
      view.unmount();
      renderPage('/candidates?sort=date&dir=asc');
      await screen.findByText('Person 1');
      expect(header(/^Date/)).toHaveAttribute('aria-sort', 'ascending');
      expect(names()).toEqual(['Person 1', 'Person 2', 'Person 3', 'Person 4']);
    });

    it('warns that the date order covers only the newest 1,000 when the legacy list is capped', async () => {
      mockApi.listCandidates.mockResolvedValue(Array.from({ length: 1000 }, (_, i) => row(i)));
      const view = renderPage('/candidates');
      await screen.findByText('Person 0');
      // Unsorted and unsearched, the cap changes nothing the page claims.
      expect(screen.queryByText(/Showing the newest/)).toBeNull();
      view.unmount();
      renderPage('/candidates?sort=date&dir=asc');
      expect(
        await screen.findByText('Showing the newest 1,000 candidates; search and the date order cover only these.'),
      ).toBeInTheDocument();
    });

    it('opens an old ?sort=waiting link unsorted, in the API order', async () => {
      mockApi.listCandidates.mockResolvedValue([row(2), row(4), row(1), row(3)]);
      renderPage('/candidates?sort=waiting&dir=asc');
      await screen.findByText('Person 1');
      expect(header(/^Date/)).toHaveAttribute('aria-sort', 'none');
      expect(header(/^Recommendation/)).toHaveAttribute('aria-sort', 'none');
      expect(names()).toEqual(['Person 2', 'Person 4', 'Person 1', 'Person 3']);
    });
  });
});

describe('the Date column', () => {
  // Midday UTC, so the calendar day is the same in UTC (CI) and India (this team's laptops).
  const middayDaysAgo = (days: number) => {
    const d = new Date(Date.now() - days * 86_400_000);
    d.setUTCHours(12, 0, 0, 0);
    return d.toISOString();
  };
  const RECENT = middayDaysAgo(30);
  const OLD_YEAR = new Date().getFullYear() - 2;
  const OLD = `${OLD_YEAR}-12-31T12:00:00.000Z`;
  const dateCell = (name: string) => {
    const cells = screen.getByRole('link', { name }).closest('tr')!.querySelectorAll('td');
    return cells[cells.length - 2];
  };

  it('prints the day every candidate was added, settled or not, with the time on hover', async () => {
    mockApi.listCandidates.mockResolvedValue([
      row(1, { status: 'screened', created_at: RECENT }),
      row(2, { status: 'rejected', created_at: RECENT }),
      row(3, { status: 'advanced', created_at: OLD }),
    ]);
    renderPage();
    await screen.findByText('Person 1');
    // "2 Oct" within the last ~11 months; older, the compact two-digit year: "31 Dec 24".
    expect(dateCell('Person 1').textContent).toMatch(/^\d{1,2} [A-Z][a-z]{2}$/);
    expect(dateCell('Person 1').textContent).toBe(formatRecentDay(RECENT));
    expect(dateCell('Person 2').textContent).toBe(formatRecentDay(RECENT));
    expect(dateCell('Person 3').textContent).toBe(`31 Dec ${String(OLD_YEAR).slice(-2)}`);
    // The exact instant for machines, and the full day and time for a pointer.
    expect(dateCell('Person 1').querySelector('time')).toHaveAttribute('datetime', RECENT);
    expect(dateCell('Person 1')).toHaveAttribute('title', `Added ${formatDateTime(RECENT)}`);
    expect(dateCell('Person 3')).toHaveAttribute('title', `Added ${formatDateTime(OLD)}`);
    expect(dateCell('Person 3').querySelector('time')).toHaveAttribute('datetime', OLD);
    // One line, figures in columns, and the column's own narrow padding.
    expect(dateCell('Person 1').className).toContain('whitespace-nowrap');
    expect(dateCell('Person 1').className).toContain('tabular-nums');
    expect(dateCell('Person 1').className).toContain('!px-1');
    expect(screen.getByRole('columnheader', { name: /^Date/ }).className).toContain('!px-1');
  });

  it('writes a valid datetime for a time with microseconds, and a dash with no title for a time it cannot read', async () => {
    mockApi.listCandidates.mockResolvedValue([
      row(1, { created_at: '2026-10-02T12:00:00.123456+00:00' }),
      row(2, { created_at: 'not a date' }),
    ]);
    renderPage();
    await screen.findByText('Person 1');
    expect(dateCell('Person 1').querySelector('time')).toHaveAttribute('datetime', '2026-10-02T12:00:00.123Z');
    expect(dateCell('Person 2').textContent).toBe('—');
    expect(dateCell('Person 2')).not.toHaveAttribute('title');
    expect(dateCell('Person 2').querySelector('time')).toBeNull();
  });
});

describe('arrivals', () => {
  const shell = (i: number, minutes: number, extra: object = {}) =>
    row(i, {
      name: null,
      email: null,
      status: 'queued',
      resume_review: 'processing',
      created_at: new Date(Date.now() - minutes * 60_000).toISOString(),
      ...extra,
    });

  it('says how many are being read and how old the oldest is, once, above the rows', async () => {
    mockApi.listCandidates.mockResolvedValue([shell(1, 3), shell(2, 22), row(3)]);
    renderPage();
    await screen.findByText('Person 3');
    expect(screen.getByText(/Arriving from Ashby: 2 candidates being read, oldest 22 min\./)).toBeInTheDocument();
  });

  it('starts the rows at a named person and leaves nobody out', async () => {
    mockApi.listCandidates.mockResolvedValue([shell(1, 3), row(2), shell(3, 5), row(4)]);
    renderPage();
    await screen.findByText('Person 2');
    expect(names()).toEqual(['Person 2', 'Person 4', 'Reading resume · 3 min', 'Reading resume · 5 min']);
  });

  it('links to the filter that shows every one of them, phone intakes included', async () => {
    const user = userEvent.setup();
    mockApi.listCandidates.mockResolvedValue([
      shell(1, 3),
      shell(2, 6, { resume_review: null, intake_type: 'phone_parsing' }),
      row(3),
    ]);
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Show them' }));
    await waitFor(() => expect(screen.getByTestId('search')).toHaveTextContent('?arriving=1'));
    expect(screen.queryByText(/Arriving from Ashby:/)).not.toBeInTheDocument();
    expect(names()).toEqual(['Reading resume · 3 min', 'Reading Ashby profile · 6 min']);
    await user.click(screen.getByRole('button', { name: 'Remove filter Arriving from Ashby' }));
    await waitFor(() => expect(screen.getByTestId('search')).toBeEmptyDOMElement());
  });

  it('counts only the rows under it, so a filter that hides them hides the line', async () => {
    mockApi.listCandidates.mockResolvedValue([shell(1, 3), row(2, { status: 'screened' })]);
    renderPage('/candidates?status=screened');
    await screen.findByText('Person 2');
    expect(screen.queryByText(/Arriving from Ashby/)).not.toBeInTheDocument();
  });

  it('prints nothing when nobody is arriving', async () => {
    renderPage();
    await screen.findByText('Person 0');
    expect(screen.queryByText(/Arriving from Ashby/)).not.toBeInTheDocument();
  });

  it('names a phone intake by what is being read', async () => {
    mockApi.listCandidates.mockResolvedValue([
      shell(1, 6, { resume_review: null, intake_type: 'phone_parsing' }),
      row(2),
    ]);
    renderPage();
    expect(await screen.findByRole('link', { name: 'Reading Ashby profile · 6 min' })).toBeInTheDocument();
  });

  it('counts a phone-intake batch, with its null resume review, and starts at a named person', async () => {
    mockApi.listCandidates.mockResolvedValue([
      shell(1, 8, { resume_review: null, intake_type: 'phone_parsing' }),
      shell(2, 9, { resume_review: null, intake_type: 'phone_parsing' }),
      row(3),
    ]);
    renderPage();
    await screen.findByText('Person 3');
    expect(screen.getByText(/Arriving from Ashby: 2 candidates being read, oldest 9 min\./)).toBeInTheDocument();
    expect(names()).toEqual(['Person 3', 'Reading Ashby profile · 8 min', 'Reading Ashby profile · 9 min']);
  });
});

describe('the page itself', () => {
  it('prints every verdict as the shared mark, in its family', async () => {
    mockApi.listCandidates.mockResolvedValue([
      row(1, { status: 'screened', latest_score: 72, latest_recommendation: 'advance' }),
      row(2, { status: 'screened', latest_score: 54, latest_recommendation: 'hold' }),
      row(3, { status: 'screened', latest_score: 31, latest_recommendation: 'reject' }),
    ]);
    const { container } = renderPage();
    await screen.findByText('Person 1');
    const marks = [...container.querySelectorAll('tbody [data-verdict-mark]')];
    expect(marks.map((m) => m.getAttribute('data-verdict-mark'))).toEqual(['full', 'half', 'empty']);
    expect(marks[0]).toHaveClass('text-ready');
    expect(marks[1]).toHaveClass('text-unresolved');
    expect(marks[2]).toHaveClass('text-closed');
    expect(marks[2].closest('[data-recommendation]')).toHaveClass('text-closed-text');
  });

  it('keeps no eyebrow or description, and Upload is not the filled action', async () => {
    renderPage();
    await screen.findByText('Person 0');
    expect(screen.queryByText('Talent workspace')).not.toBeInTheDocument();
    expect(screen.queryByText(/move candidates through screening/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload resume' }).className).not.toMatch(/bg-info\b/);
  });

  it('reads "Review", not a decision this page cannot make', async () => {
    mockApi.listCandidates.mockResolvedValue([row(1, { status: 'screened' })]);
    renderPage();
    expect(await screen.findByRole('link', { name: /^Review\s*, Person 1$/ })).toBeInTheDocument();
    expect(screen.queryByText(/Review & decide/)).not.toBeInTheDocument();
  });
});

describe('a failed roles read', () => {
  it('says what is missing, with a Retry, and the rows stay', async () => {
    const user = userEvent.setup();
    mockApi.listRoles.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    await screen.findByText('Person 0');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Roles couldn't load/);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(mockApi.listRoles).toHaveBeenCalledTimes(2);
  });
});
