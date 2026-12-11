/**
 * CandidatesPage — pipeline list with URL-addressable drill-down filters.
 *
 * Covers: loading/empty states, table + next-action, upload card, role filter,
 * URL status deep-link + toggle + clear (deep link / back-forward friendly),
 * keyboard/axe.
 */

import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { closeFilters, filterGroup, optionCount, stripFigure, toggleFilter } from '../test/candidateFilters';
import userEvent from '@testing-library/user-event';
import { optionsOf, pickOption } from '../components/design/__tests__/helpers';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockRole } from '../test/helpers';
import { ApiError } from '../lib/api-client';
import { API_ERROR_COPY } from '../lib/api-error-copy';
import { EMPTY_FUNNEL_TOTALS } from '../test/funnel';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  uploadResume: vi.fn(),
  // See EMPTY_FUNNEL_TOTALS: the per-role pipeline chart calls this on mount.
  getScreeningFunnel: vi.fn(),
  // NOT used by this page any more: the role filter reads `has_ashby_mapping`
  // off the roles. Kept as a spy so a test can prove it is never called.
  listAshbyMappings: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    listCandidates: (...args: any[]) => mockApi.listCandidates(...args),
    uploadResume: (...args: any[]) => mockApi.uploadResume(...args),
    getScreeningFunnel: (...args: any[]) => mockApi.getScreeningFunnel(...args),
    listAshbyMappings: (...args: any[]) => mockApi.listAshbyMappings(...args),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
  },
  ApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) {
      super(m);
      this.status = s;
    }
  },
}));

const CANDIDATES = [
  mockCandidate, // status: new, email jane@example.com, unassessed
  {
    ...mockCandidate,
    id: 'c-screened',
    name: 'Screened Sam',
    email: 'sam@example.com',
    status: 'screened',
    latest_recommendation: 'advance',
    latest_score: 82,
  },
  {
    ...mockCandidate,
    id: 'c-screening',
    name: 'Screening Sara',
    email: 'sara@example.com',
    status: 'screening',
    latest_recommendation: 'reject',
    latest_score: 41,
  },
];

function renderPage(entry = '/candidates', ui: ReactNode = <CandidatesPage />) {
  return render(<MemoryRouter initialEntries={[entry]}>{ui}</MemoryRouter>);
}

function LocationProbe() {
  return <output data-testid="location">{useLocation().search}</output>;
}

/** The page plus a readout of the current query string. */
function withLocation(): ReactNode {
  return (
    <>
      <CandidatesPage />
      <LocationProbe />
    </>
  );
}

/**
 * Each row's cell under the column headed `name`, keyed by the candidate's
 * name. POSITIONAL on purpose: several columns (Role, Skills, Exp., Waiting)
 * can show "—", so an unscoped text query cannot tell which column said it.
 */
function columnByCandidate(name: string): Map<string, string> {
  const table = screen.getByRole('table');
  const headers = Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent);
  const index = headers.indexOf(name);
  if (index < 0) throw new Error(`no "${name}" column in [${headers.join(', ')}]`);
  const out = new Map<string, string>();
  for (const row of Array.from(table.querySelectorAll('tbody tr'))) {
    const candidate = row.querySelector('a')?.textContent ?? '';
    out.set(candidate, row.querySelectorAll('td')[index]?.textContent ?? '');
  }
  return out;
}

describe('CandidatesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.listRoles.mockResolvedValue([mockRole]);
    mockApi.listCandidates.mockResolvedValue(CANDIDATES);
    mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
  });

  it('says a failed list load in plain words, and its Retry reloads the list', async () => {
    mockApi.listCandidates.mockRejectedValueOnce(
      new ApiError('service_unavailable', 503, 'service_unavailable'),
    );
    renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("The candidate list couldn't load.");
    expect(alert).toHaveTextContent(API_ERROR_COPY.service_unavailable);
    expect(document.body).not.toHaveTextContent('service_unavailable');
    // Not the empty state: nobody knows yet whether the list is empty.
    expect(screen.queryByText('No candidates yet')).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('link', { name: 'Screened Sam' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(2);
  });

  it('never prints an unknown code from a failed list load', async () => {
    mockApi.listCandidates.mockRejectedValue(new ApiError('some_future_code', 500, 'some_future_code'));
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert).not.toHaveTextContent('some_future_code');
    expect(alert).toHaveTextContent(/something went wrong/i);
  });

  it('shows loading state initially', () => {
    mockApi.listCandidates.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(screen.getByText('Loading candidates…')).toBeInTheDocument();
  });

  it('shows empty state when no candidates', async () => {
    mockApi.listCandidates.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('No candidates yet')).toBeInTheDocument();
    // The hint no longer says "above": the upload form is collapsed by
    // default, so pointing at it in prose would point off screen. The empty
    // state carries a button that OPENS it instead.
    expect(
      screen.getByText('Upload a resume to parse a candidate and add them here.'),
    ).toBeInTheDocument();
    const open = screen.getByRole('button', { name: 'Upload a resume' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(open);
    expect(await screen.findByRole('button', { name: 'Upload & Parse' })).toBeInTheDocument();
  });

  it('keeps the upload form COLLAPSED until asked for', async () => {
    // Owner request 2026-09-22: candidates arrive from Ashby, so an
    // always-open upload form pushed the pipeline below the fold.
    renderPage();
    await screen.findByText('Jane Doe');
    expect(screen.queryByRole('button', { name: 'Upload & Parse' })).not.toBeInTheDocument();

    const toggle = screen.getAllByRole('button', { name: 'Upload resume' })[0];
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);

    expect(await screen.findByRole('button', { name: 'Upload & Parse' })).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('renders the candidates table with status badge + next action', async () => {
    renderPage();
    expect(await screen.findByText('Jane Doe')).toBeInTheDocument();
    expect(screen.getByText('jane@example.com')).toBeInTheDocument();
    expect(screen.getAllByText('5 yr').length).toBeGreaterThanOrEqual(1);
    // Status vocabulary label + actionable next step for a "new" candidate.
    expect(screen.getAllByText('New').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Start screening')).toBeInTheDocument();
  });

  it('links each candidate name to its workspace', async () => {
    renderPage();
    const link = await screen.findByRole('link', { name: 'Jane Doe' });
    expect(link).toHaveAttribute('href', '/candidates/candidate-1');
  });

  it('renders the upload card with file input and role select', async () => {
    renderPage();
    expect(await screen.findByText('Upload a resume')).toBeInTheDocument();
    expect(
      screen.getByText('PDF or DOCX. Parsing runs an LLM and can take 10–20 seconds.'),
    ).toBeInTheDocument();
    const fileInput = screen.getByLabelText('Resume file');
    expect(fileInput).toHaveAttribute('type', 'file');
    expect(screen.getAllByText('Senior Frontend Engineer').length).toBeGreaterThanOrEqual(1);
  });

  /** The role filter's option names, read by opening it. */
  async function roleFilterOptions(): Promise<string[]> {
    const user = userEvent.setup();
    await screen.findByRole('button', { name: /^Filter by role/ });
    return optionsOf(user, /^Filter by role/);
  }

  it('renders the role filter', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: 'Filter by role All roles' })).toBeInTheDocument();
  });

  // ── Role filter: mapped roles only (M008) ─────────────────────────────
  //
  // The SERVER flags each role `has_ashby_mapping` (any non-archived mapping,
  // live, paused or drift). The page reads the flag off the roles it already
  // loads and makes no mappings request of its own.

  it('lists roles the server flags mapped — live, paused, drift all arrive true — never one flagged false; by title, sorted, values = ids', async () => {
    mockApi.listRoles.mockResolvedValue([
      { ...mockRole, agent_name: 'Gopu', has_ashby_mapping: true }, // role-1 live
      { ...mockRole, id: 'role-2', title: 'Backend Engineer', has_ashby_mapping: true }, // live
      { ...mockRole, id: 'role-3', title: 'Paused Role', has_ashby_mapping: true }, // paused-only
      { ...mockRole, id: 'role-4', title: 'Drifted Role', has_ashby_mapping: true }, // drift
      { ...mockRole, id: 'role-5', title: 'Unmapped Role', has_ashby_mapping: false },
    ]);
    renderPage();
    expect(await roleFilterOptions()).toEqual([
      'All roles',
      'Backend Engineer',
      'Drifted Role',
      'Paused Role',
      'Senior Frontend Engineer',
    ]);
    // An option's value is the role id: the choice reaches the API as one.
    await pickOption(userEvent.setup(), /^Filter by role/, 'Paused Role');
    await waitFor(() => expect(mockApi.listCandidates).toHaveBeenLastCalledWith('role-3'));
  });

  it('makes NO mappings request: the flag comes with the roles', async () => {
    mockApi.listRoles.mockResolvedValue([{ ...mockRole, has_ashby_mapping: true }]);
    renderPage();
    await screen.findByRole('button', { name: /^Filter by role/ });
    expect(mockApi.listAshbyMappings).not.toHaveBeenCalled();
  });

  it('tells same-titled mapped roles apart as "Title — Agent", then by number', async () => {
    mockApi.listRoles.mockResolvedValue([
      { ...mockRole, id: 'r1', title: 'Sales Program Advisor', agent_name: 'Gopu', has_ashby_mapping: true },
      { ...mockRole, id: 'r2', title: 'Sales Program Advisor', agent_name: 'Meera', has_ashby_mapping: true },
      { ...mockRole, id: 'r3', title: 'Support', agent_name: null, has_ashby_mapping: true },
      { ...mockRole, id: 'r4', title: 'Support', has_ashby_mapping: true },
    ]);
    renderPage();
    expect(await roleFilterOptions()).toEqual([
      'All roles',
      'Sales Program Advisor — Gopu',
      'Sales Program Advisor — Meera',
      'Support',
      'Support · 2',
    ]);

    // Picking an option still filters on the role ID.
    await pickOption(userEvent.setup(), /^Filter by role/, 'Support · 2');
    await waitFor(() => expect(mockApi.listCandidates).toHaveBeenLastCalledWith('r4'));
  });

  it('lists EVERY role when the roles carry no flag (an API older than it)', async () => {
    mockApi.listRoles.mockResolvedValue([
      mockRole,
      { ...mockRole, id: 'role-2', title: 'Backend Engineer' },
    ]);
    renderPage();
    expect(await roleFilterOptions()).toEqual(['All roles', 'Backend Engineer', 'Senior Frontend Engineer']);
  });

  it('hides the role filter when no role is mapped (no lonely "All roles")', async () => {
    mockApi.listRoles.mockResolvedValue([{ ...mockRole, has_ashby_mapping: false }]);
    renderPage();
    // The roles have loaded once the Role column resolves the title.
    const table = await screen.findByRole('table');
    await within(table).findAllByText('Senior Frontend Engineer');
    expect(screen.queryByRole('button', { name: /^Filter by role/ })).not.toBeInTheDocument();
  });

  it('falls back to "All roles" when the URL selects a role the server flags unmapped', async () => {
    mockApi.listRoles.mockResolvedValue([
      { ...mockRole, has_ashby_mapping: true },
      { ...mockRole, id: 'role-2', title: 'Backend Engineer', has_ashby_mapping: false },
    ]);
    renderPage('/candidates?role=role-2&status=screened', withLocation());
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?status=screened'));
    expect(await screen.findByRole('button', { name: 'Filter by role All roles' })).toBeInTheDocument();
    // The list re-reads unscoped; the other filters survive.
    await waitFor(() => expect(mockApi.listCandidates).toHaveBeenLastCalledWith(undefined));
    expect(screen.queryByText('Role: Backend Engineer')).not.toBeInTheDocument();
  });

  it('keeps a URL role the server flags mapped (e.g. its only mapping is PAUSED)', async () => {
    mockApi.listRoles.mockResolvedValue([
      { ...mockRole, has_ashby_mapping: false },
      { ...mockRole, id: 'role-2', title: 'Backend Engineer', has_ashby_mapping: true },
    ]);
    renderPage('/candidates?role=role-2', withLocation());
    expect(await screen.findByRole('button', { name: 'Filter by role Backend Engineer' })).toBeInTheDocument();
    expect(screen.getByTestId('location').textContent).toBe('?role=role-2');
    expect(mockApi.listCandidates).toHaveBeenLastCalledWith('role-2');
  });

  it('keeps a URL role on an API older than the flag — absence is not a verdict', async () => {
    mockApi.listRoles.mockResolvedValue([
      mockRole,
      { ...mockRole, id: 'role-2', title: 'Backend Engineer' },
    ]);
    renderPage('/candidates?role=role-2', withLocation());
    expect(await screen.findByRole('button', { name: 'Filter by role Backend Engineer' })).toBeInTheDocument();
    expect(screen.getByTestId('location').textContent).toBe('?role=role-2');
  });

  it('never clears a URL role while the roles are loading; clears it once they say unmapped', async () => {
    let releaseRoles: (r: unknown) => void = () => {};
    mockApi.listRoles.mockReturnValue(new Promise((res) => { releaseRoles = res; }));
    renderPage('/candidates?role=role-2&status=screened', withLocation());
    await screen.findByText('Screened Sam');
    expect(mockApi.listCandidates).toHaveBeenCalledWith('role-2');
    expect(screen.getByTestId('location').textContent).toBe('?role=role-2&status=screened');

    // Loaded, and role-2 is flagged unmapped: NOW it falls back.
    releaseRoles([
      { ...mockRole, has_ashby_mapping: true },
      { ...mockRole, id: 'role-2', title: 'Backend Engineer', has_ashby_mapping: false },
    ]);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?status=screened'));
  });

  it('keeps a URL role when the roles read FAILS', async () => {
    mockApi.listRoles.mockRejectedValue(new Error('boom'));
    renderPage('/candidates?role=role-2', withLocation());
    await screen.findByText('Jane Doe');
    await waitFor(() => expect(mockApi.listCandidates).toHaveBeenLastCalledWith('role-2'));
    expect(screen.getByTestId('location').textContent).toBe('?role=role-2');
  });

  it('applies a status filter from the URL (deep link)', async () => {
    renderPage('/candidates?status=screened');
    // Only the screened candidate is visible.
    expect(await screen.findByText('Screened Sam')).toBeInTheDocument();
    expect(screen.queryByText('Jane Doe')).not.toBeInTheDocument();
    expect(screen.queryByText('Screening Sara')).not.toBeInTheDocument();
    // Count summary reflects the filtered subset.
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    // Active filter chip is shown.
    expect(screen.getByText('Active filters:')).toBeInTheDocument();
  });

  it('toggles a status filter into the URL and clears it', async () => {
    renderPage();
    await screen.findByText('Jane Doe');
    toggleFilter('Stage', /^Screened/i);
    // After toggling, only the screened candidate remains.
    expect(await screen.findByText('Screened Sam')).toBeInTheDocument();
    expect(screen.queryByText('Jane Doe')).not.toBeInTheDocument();
    // Clear all restores the full list.
    fireEvent.click(screen.getByRole('button', { name: /clear all/i }));
    expect(await screen.findByText('Jane Doe')).toBeInTheDocument();
  });

  it('shows a truthful empty state when filters match nothing', async () => {
    renderPage('/candidates?status=rejected');
    expect(await screen.findByText('No candidates match these filters')).toBeInTheDocument();
  });

  it('shows the recommendation column and applies a recommendation deep link', async () => {
    renderPage('/candidates?recommendation=advance');
    // Only the advance-recommended candidate is visible.
    expect(await screen.findByText('Screened Sam')).toBeInTheDocument();
    expect(screen.queryByText('Screening Sara')).not.toBeInTheDocument();
    expect(screen.queryByText('Jane Doe')).not.toBeInTheDocument();
    // The recommendation is visibly shown (badge + score) in the table.
    const table = screen.getByRole('table', { name: /candidates in your pipeline/i });
    expect(within(table).getByText('Select')).toBeInTheDocument();
    expect(within(table).getByText('82')).toBeInTheDocument();
    expect(screen.getByText('Rec: Select')).toBeInTheDocument();
  });

  it('applies the assessed deep link (average-score cohort)', async () => {
    renderPage('/candidates?assessed=1');
    // Only candidates with a latest score remain (Sam + Sara), not the unassessed Jane.
    expect(await screen.findByText('Screened Sam')).toBeInTheDocument();
    expect(screen.getByText('Screening Sara')).toBeInTheDocument();
    expect(screen.queryByText('Jane Doe')).not.toBeInTheDocument();
    expect(screen.getByText('Assessed')).toBeInTheDocument();
  });

  it('toggles a recommendation filter into the URL', async () => {
    renderPage();
    await screen.findByText('Jane Doe');
    toggleFilter('AI recommendation', /^Reject/i);
    expect(await screen.findByText('Screening Sara')).toBeInTheDocument();
    expect(screen.queryByText('Screened Sam')).not.toBeInTheDocument();
    expect(screen.queryByText('Jane Doe')).not.toBeInTheDocument();
  });

  it('upload button is disabled without a file', async () => {
    mockApi.listCandidates.mockResolvedValue([]);
    renderPage();
    // The panel is collapsed by default now, so it has to be opened before
    // its submit button exists to assert on.
    fireEvent.click((await screen.findAllByRole('button', { name: 'Upload resume' }))[0]);
    expect(screen.getByRole('button', { name: 'Upload & Parse' })).toBeDisabled();
  });

  it('shows the ROLE each candidate applied for', async () => {
    mockApi.listRoles.mockResolvedValue([
      mockRole,
      { ...mockRole, id: 'role-2', title: 'Backend Engineer' },
    ]);
    mockApi.listCandidates.mockResolvedValue([
      CANDIDATES[0],
      CANDIDATES[1],
      { ...CANDIDATES[2], role_id: 'role-2' },
    ]);
    renderPage();
    await screen.findByText('Jane Doe');
    const header = screen.getByRole('columnheader', { name: 'Role' });
    expect(header).toBeInTheDocument();
    // Scoped to the TABLE: the role title also appears in the role-filter
    // dropdown, so an unscoped query would pass on the wrong element.
    // TWO roles in the fixture, deliberately: with every candidate on one role
    // a component that rendered a CONSTANT would pass this test.
    const table = screen.getByRole('table');
    expect(within(table).getAllByText('Senior Frontend Engineer').length).toBe(2);
    expect(within(table).getByText('Backend Engineer')).toBeInTheDocument();
    // Resolved to the role's TITLE, never the raw uuid.
    expect(table.innerHTML).not.toContain('role-2');
  });

  it('says "No role" rather than leaving the cell blank', async () => {
    mockApi.listCandidates.mockResolvedValue([{ ...mockCandidate, role_id: null }]);
    renderPage();
    await screen.findByText('Jane Doe');
    expect(within(screen.getByRole('table')).getByText('No role')).toBeInTheDocument();
  });

  it('says "—", NOT "Unknown role", until the roles request settles', async () => {
    // The two fetches race. Whenever candidates won, `roleTitleById` was empty
    // and every row claimed its role had been deleted.
    let releaseRoles: (r: unknown) => void = () => {};
    mockApi.listRoles.mockReturnValue(
      new Promise((res) => {
        releaseRoles = res;
      }),
    );
    renderPage();
    await screen.findByText('Jane Doe');
    const table = screen.getByRole('table');
    expect(within(table).queryByText('Unknown role')).not.toBeInTheDocument();
    // Scoped to the ROLE column: other columns say "—" too, and would
    // satisfy an unscoped query on their own.
    expect([...columnByCandidate('Role').values()]).toEqual(['—', '—', '—']);

    releaseRoles([mockRole]);
    expect(await within(table).findAllByText('Senior Frontend Engineer')).toHaveLength(3);
  });

  it('says "—" when the roles request FAILS, never "Unknown role"', async () => {
    // A failed fetch is not knowledge. `.finally(() => setRolesLoaded(true))`
    // treated it as knowledge and put every row back to "Unknown role" — a
    // positive claim that every candidate's role had been deleted. Nothing
    // covered the rejection path, so re-adding `.finally` passed the suite.
    mockApi.listRoles.mockRejectedValue(new Error('boom'));
    renderPage();
    await screen.findByText('Jane Doe');
    const table = screen.getByRole('table');
    expect(within(table).queryByText('Unknown role')).not.toBeInTheDocument();
    expect(within(table).queryByText('Senior Frontend Engineer')).not.toBeInTheDocument();
    // POSITIVE too: two absences are also satisfied by a cell that renders
    // nothing at all, which is not what "says —" claims. Scoped to the ROLE
    // column, because another column's own "—" would otherwise satisfy it.
    expect([...columnByCandidate('Role').values()]).toEqual(['—', '—', '—']);
  });

  // ── No Agent column (owner, 2026-12-11) ───────────────────────────────

  it('has NO Agent column: Role, right after Name, is the one that stays', async () => {
    renderPage();
    await screen.findByText('Jane Doe');
    const headers = within(screen.getByRole('table'))
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(screen.queryByRole('columnheader', { name: 'Agent' })).not.toBeInTheDocument();
    expect(headers).not.toContain('Agent');
    expect(headers.slice(0, 2)).toEqual(['Name', 'Role']);
  });

  it("shows each candidate's role TITLE and never the agent's name in the table", async () => {
    mockApi.listRoles.mockResolvedValue([
      { ...mockRole, agent_name: '  Gopu  ' },
      { ...mockRole, id: 'role-2', title: 'Backend Engineer', agent_name: 'Meera' },
      { ...mockRole, id: 'role-3', title: 'QA Analyst', agent_name: null },
    ]);
    mockApi.listCandidates.mockResolvedValue([
      CANDIDATES[0], // role-1, agent Gopu
      { ...CANDIDATES[1], role_id: 'role-2' }, // agent Meera
      { ...CANDIDATES[2], role_id: 'role-3' }, // no agent name
      { ...mockCandidate, id: 'c-none', name: 'Roleless Rui', role_id: null }, // no role
      { ...mockCandidate, id: 'c-gone', name: 'Gone Gil', role_id: 'role-gone' }, // not in list
    ]);
    renderPage();
    const table = await screen.findByRole('table');
    await within(table).findByText('Backend Engineer');
    expect(Object.fromEntries(columnByCandidate('Role'))).toEqual({
      'Jane Doe': 'Senior Frontend Engineer',
      'Screened Sam': 'Backend Engineer',
      'Screening Sara': 'QA Analyst',
      'Roleless Rui': 'No role',
      'Gone Gil': 'Unknown role',
    });
    expect(within(table).queryByText(/Gopu|Meera/)).not.toBeInTheDocument();
  });

  it('opens an old link sorted by agent on the default order, without an error', async () => {
    // The list never had an agent sort; a hand-made or stale `sort=agent` is ignored like any unknown key.
    const plain = renderPage('/candidates');
    await screen.findByText('Jane Doe');
    const defaultOrder = [...columnByCandidate('Name').keys()];
    plain.unmount();

    renderPage('/candidates?sort=agent&dir=asc');
    await screen.findByText('Jane Doe');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    for (const name of [/^Recommendation/, /^Waiting/]) {
      expect(screen.getByRole('columnheader', { name })).toHaveAttribute('aria-sort', 'none');
    }
    expect([...columnByCandidate('Name').keys()]).toEqual(defaultOrder);
    expect(defaultOrder).toHaveLength(3);
  });

  it('says a failed roles load without naming the Agent column', async () => {
    mockApi.listRoles.mockRejectedValue(new Error('boom'));
    renderPage();
    await screen.findByText('Jane Doe');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Roles couldn't load, so the Role column shows a dash/);
    expect(alert).not.toHaveTextContent(/Agent/);
  });

  it('MOVES FOCUS into the panel only from the far-away trigger', async () => {
    // The mechanism has been rewritten twice (rAF-in-a-state-updater, then an
    // effect) with no assertion either time. APG: a disclosure whose content
    // follows the trigger must NOT steal focus; the empty-state button is
    // hundreds of pixels below the panel, so it must.
    mockApi.listCandidates.mockResolvedValue([]);
    renderPage();
    await screen.findByText('No candidates yet');

    fireEvent.click(screen.getByRole('button', { name: 'Upload a resume' }));
    const panel = await screen.findByRole('region', { name: 'Upload a resume' });
    expect(panel).toHaveFocus();

    // Close, then reopen from the HEADER button: focus must stay put.
    fireEvent.click(screen.getByRole('button', { name: 'Upload a resume' }));
    const header = screen.getByRole('button', { name: 'Upload resume' });
    header.focus();
    fireEvent.click(header);
    expect(header).toHaveFocus();
  });

  it('marks a role the roles list does not carry, instead of showing its uuid', async () => {
    // Reachable when a role is deleted, or filtered out of the caller's
    // scope. A raw uuid in the cell is worse than useless to a recruiter.
    mockApi.listCandidates.mockResolvedValue([{ ...mockCandidate, role_id: 'role-gone' }]);
    renderPage();
    await screen.findByText('Jane Doe');
    const table = screen.getByRole('table');
    expect(within(table).getByText('Unknown role')).toBeInTheDocument();
    // Checked against the MARKUP: the uuid used to ship in a data- attribute,
    // which `queryByText` would never have found — confirming the id of a role
    // the viewer may have no scope to see.
    expect(table.innerHTML).not.toContain('role-gone');
  });

  it('COUNTS EVERY STATUS, including the one the old pill row omitted', async () => {
    // `consent_declined` is terminal and URL-only, so the pill row justifiably
    // left it out. A bar claiming to partition the whole list cannot: those
    // candidates used to land in an unnamed "Unaccounted" block, and for this
    // product a consent refusal is the outcome people most need to see.
    //
    // This fixture is also what makes the DENOMINATOR testable at all. With
    // the default three candidates the segment counts sum to exactly
    // `candidates.length`, so a correct `total` and a bar that rescales to its
    // own parts are indistinguishable.
    mockApi.listCandidates.mockResolvedValue([
      ...CANDIDATES,
      { ...mockCandidate, id: 'c-declined', name: 'Declined Dana', status: 'consent_declined' },
    ]);
    renderPage();
    await screen.findByText('Declined Dana');

    // The strip on the page, and the Stage option in the Filters panel, both count them.
    expect(stripFigure('consent_declined')).toBe('1');
    expect(optionCount('Stage', 'consent_declined')).toBe('1');
    // ...and therefore no unnamed hole.
    expect(stripFigure('__remainder')).toBeUndefined();
    expect(screen.queryByText('Unaccounted')).not.toBeInTheDocument();
  });

  it('charts each status with its own figure', async () => {
    renderPage();
    await screen.findByText('Jane Doe');
    // Read off the data hooks, not `parentElement.textContent`: `toContain('1')`
    // also passes for 10, 11 and 21. The strip and the panel say the same.
    for (const [key, figure] of [['new', '1'], ['screening', '1'], ['screened', '1'], ['advanced', '0']] as const) {
      expect(stripFigure(key), key).toBe(figure);
      expect(optionCount('Stage', key), key).toBe(figure);
    }
  });

  it('measures RECOMMENDATION against those that HAVE one, not the whole list', async () => {
    // Two of three candidates carry a recommendation. Against all three the bar
    // would sit a third empty and imply the unscreened candidate was "not
    // recommended" rather than "not yet screened" — which shows up as a
    // remainder, so that is what this asserts.
    renderPage();
    await screen.findByText('Jane Doe');
    const group = filterGroup('AI recommendation');
    expect(within(group).getByText('Of 2 with a recommendation.')).toBeInTheDocument();
    expect(optionCount('AI recommendation', 'advance')).toBe('1');
    expect(optionCount('AI recommendation', 'reject')).toBe('1');
    // 1 + 1 against a denominator of 2 leaves nothing unaccounted. Measured against all three, the
    // panel's bar would name a remainder of 1, on screen.
    expect(group.querySelector('[data-segment-value="__remainder"]')).toBeNull();
    expect(within(group).queryByText('Unaccounted')).not.toBeInTheDocument();
    expect(group.querySelectorAll('[data-pipeline-segment]')).toHaveLength(2);
  });

  it('names a recommendation it has no option for, in the panel, rather than rescale the bar', async () => {
    // Counted in "Of N with a recommendation." but not Select, Borderline or Reject: the bar must say
    // so, never stretch the three it knows over the whole.
    mockApi.listCandidates.mockResolvedValue([
      ...CANDIDATES,
      { ...mockCandidate, id: 'c-odd', name: 'Odd Olu', status: 'screened', latest_recommendation: 'maybe', latest_score: 50 },
    ]);
    renderPage();
    await screen.findByText('Odd Olu');
    const group = filterGroup('AI recommendation');
    expect(within(group).getByText('Of 3 with a recommendation.')).toBeInTheDocument();
    const named = group.querySelector('[data-pipeline-discrepancy]') as HTMLElement;
    expect(named).not.toBeNull();
    expect(named.className).not.toContain('sr-only');
    expect(within(named).getByText('Unaccounted')).toBeInTheDocument();
    expect(named.querySelector('[data-segment-value="__remainder"]')?.textContent).toBe('1');
  });

  it('names a status the strip has no segment for, on screen, under the strip', async () => {
    mockApi.listCandidates.mockResolvedValue([
      ...CANDIDATES,
      { ...mockCandidate, id: 'c-odd', name: 'Odd Olu', status: 'archived_somehow' },
    ]);
    renderPage();
    await screen.findByText('Odd Olu');
    const strip = document.querySelector('[data-status-strip]') as HTMLElement;
    const named = strip.querySelector('[data-pipeline-discrepancy]') as HTMLElement;
    expect(named).not.toBeNull();
    expect(named.className).not.toContain('sr-only');
    expect(named.querySelector('[data-segment-value="__remainder"]')?.textContent).toBe('1');
  });

  it('keeps the recommendation filter REACHABLE with nothing assessed yet', async () => {
    // Gating the control on "some candidate has a recommendation" made the
    // filter disappear in a fresh workspace. The pill row it replaced was
    // always present.
    mockApi.listCandidates.mockResolvedValue([
      { ...mockCandidate, latest_recommendation: null, latest_score: null },
    ]);
    renderPage();
    await screen.findByText('Jane Doe');
    const group = filterGroup('AI recommendation');
    expect(within(group).getByRole('checkbox', { name: /Select/i })).toBeInTheDocument();
    expect(within(group).getByRole('checkbox', { name: /Borderline/i })).toBeInTheDocument();
    // No denominator claim when there is no denominator.
    expect(screen.queryByText(/with a recommendation\./)).not.toBeInTheDocument();
  });

  it('KEEPS the status filter reachable on an empty list', async () => {
    // Was "draws no status control at all". Gating it on `length > 0` meant
    // selecting a role with no candidates removed the very toggle that had set
    // the filter, leaving it un-pressable except via the Active-filters chip —
    // while the recommendation control beside it stayed. The pill row both
    // replaced was unconditional.
    mockApi.listCandidates.mockResolvedValue([]);
    renderPage();
    await screen.findByText('No candidates yet');
    expect(within(filterGroup('Stage')).getByRole('checkbox', { name: /^Screened/i })).toBeInTheDocument();
    // No track is drawn for an empty cohort: not the strip, not the panel's bar.
    expect(document.querySelector('[data-pipeline-track]')).toBeNull();
  });

  it('THE PANEL IS THE FILTER — a tick applies at once, and the URL contract survives', async () => {
    // The chip rows are gone; the Stage checkboxes are the toggles (owner-approved picture "Filter A").
    // A tick applies while the panel is open, with no Apply step; deep links, the checked state and
    // "Clear all" all still hang off the same filters.
    renderPage();
    await screen.findByText('Jane Doe');
    const screened = within(filterGroup('Stage')).getByRole('checkbox', { name: /^Screened/i });
    expect(screened).not.toBeChecked();

    fireEvent.click(screened);
    expect(await screen.findByText('Screened Sam')).toBeInTheDocument();
    expect(screen.queryByText('Jane Doe')).not.toBeInTheDocument();
    expect(within(filterGroup('Stage')).getByRole('checkbox', { name: /^Screened/i })).toBeChecked();
    closeFilters();

    fireEvent.click(screen.getByRole('button', { name: /clear all/i }));
    expect(await screen.findByText('Jane Doe')).toBeInTheDocument();
  });

  it('says the bar describes the LOADED set, not the filtered one', async () => {
    // The heading two lines above can read "1 of 3", and a picture under it is
    // taken to be a picture of the 1. The role filter narrows this bar
    // server-side; the status filter does not.
    renderPage('/candidates?status=screened');
    await screen.findByText('Screened Sam');
    expect(screen.getByText(/Across all 3 loaded candidates/)).toBeInTheDocument();

    // The DENOMINATOR, not just the caption. With a filter active the loaded
    // set is 3 and the visible set is 1, so measuring the bar against
    // `visible.length` makes its own segments overflow their stated cohort —
    // which surfaces as a "Figures disagree" entry. Asserting the caption
    // alone let `total={visible.length}` pass, i.e. the bar silently became a
    // picture of the filtered 1 that the caption denies.
    expect(stripFigure('__overflow')).toBeUndefined();
    expect(screen.queryByText('Figures disagree, over by')).not.toBeInTheDocument();
    // Every loaded candidate is still counted, filter or no filter.
    expect(stripFigure('new')).toBe('1');
    expect(stripFigure('screened')).toBe('1');
  });

  it('has no axe violations with candidates', async () => {
    const { container } = renderPage();
    await screen.findByText('Jane Doe');
    await expect(container).toHaveNoViolations();
  });

  it('has no axe violations in empty state', async () => {
    mockApi.listCandidates.mockResolvedValue([]);
    const { container } = renderPage();
    await screen.findByText('No candidates yet');
    await expect(container).toHaveNoViolations();
  });
});

describe('CandidatesPage table columns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.listRoles.mockResolvedValue([mockRole]);
    mockApi.listCandidates.mockResolvedValue(CANDIDATES);
    mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
  });

  /** The row whose name link is `name`. */
  function rowOf(name: string): HTMLElement {
    const link = within(screen.getByRole('table')).getByRole('link', { name });
    return link.closest('tr') as HTMLElement;
  }

  it('makes the next action a link-button to where the step happens', async () => {
    renderPage();
    await screen.findByText('Jane Doe');
    // A decision opens the Review tab directly; a screening opens the
    // candidate, where the call and invite controls live.
    const review = within(rowOf('Screened Sam')).getByRole('link', {
      name: /^Review\s*, Screened Sam$/,
    });
    expect(review).toHaveAttribute('href', '/candidates/c-screened?tab=phone');
    const start = within(rowOf('Jane Doe')).getByRole('link', {
      name: /^Start screening\s*, Jane Doe$/,
    });
    expect(start).toHaveAttribute('href', '/candidates/candidate-1');
    // A real control: the shell's secondary button at the 36px floor.
    expect(start.className).toContain('min-h-9');
  });

  it('shows a dash, not a second copy of the status, when there is nothing to do', async () => {
    renderPage();
    await screen.findByText('Screening Sara');
    const row = rowOf('Screening Sara');
    // Only the name links out of a waiting row.
    expect(within(row).getAllByRole('link')).toHaveLength(1);
    const cells = row.querySelectorAll('td');
    const next = cells[cells.length - 1];
    expect(next.textContent).toContain('—');
    // The words stay for screen readers and on hover.
    expect(next.querySelector('[title]')).toHaveAttribute('title', 'Screening in progress');
  });

  it('never wraps the experience, recommendation or next-action cells', async () => {
    renderPage();
    await screen.findByText('Jane Doe');
    const table = screen.getByRole('table');
    const headers = Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent ?? '');
    const cells = rowOf('Screened Sam').querySelectorAll('td');
    for (const column of ['Exp.', 'Recommendation', 'Waiting', 'Next action']) {
      const at = headers.findIndex((header) => header.startsWith(column));
      expect(cells[at].className, column).toContain('whitespace-nowrap');
    }
  });

  it('lets a long status break inside its badge, so the column keeps to its budget', async () => {
    renderPage();
    await screen.findByText('Jane Doe');
    const badge = within(rowOf('Screened Sam')).getByText('Screened').closest('[data-status-badge]');
    expect(badge?.className).not.toContain('whitespace-nowrap');
    expect(badge?.parentElement?.className).toContain('max-w-[11rem]');
  });

  it('truncates email and skills only with the full value in title', async () => {
    mockApi.listCandidates.mockResolvedValue([
      { ...mockCandidate, skills: ['React', 'TypeScript', 'Node.js', 'GraphQL'] },
    ]);
    renderPage();
    await screen.findByText('Jane Doe');
    const row = rowOf('Jane Doe');
    expect(within(row).getByText('jane@example.com')).toHaveAttribute('title', 'jane@example.com');
    expect(within(row).getByTitle('React, TypeScript, Node.js, GraphQL')).toHaveTextContent(
      'React, TypeScript+2',
    );
  });
});
