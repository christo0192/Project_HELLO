/**
 * CandidatesPage — the dropdown lists ASHBY JOBS (owner request 2026-12-07).
 *
 * One HELLO role can be mapped to several Ashby jobs (an India job and a US
 * job on one role), so the old role dropdown could not tell them apart. The
 * dropdown now lists every non-archived Ashby job by its saved name and
 * filters the loaded rows on their own `ashby_job_id`, client-side, so
 * choosing a job never refetches the list. `?role=` links keep working, and
 * when the jobs read fails or the rows predate `ashby_job_id`, the page keeps
 * the role dropdown exactly as before.
 *
 * Every name, email and id here is made up.
 */
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { closeFilters, optionCount, stripFigure } from '../test/candidateFilters';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import userEvent from '@testing-library/user-event';
import { optionsOf, pickOption } from '../components/design/__tests__/helpers';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockRole } from '../test/helpers';
import { funnelTotals } from '../test/funnel';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  uploadResume: vi.fn(),
  getScreeningFunnel: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    listCandidates: (...args: any[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: any[]) => mockApi.listCandidateAshbyJobs(...args),
    uploadResume: (...args: any[]) => mockApi.uploadResume(...args),
    getScreeningFunnel: (...args: any[]) => mockApi.getScreeningFunnel(...args),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
  },
  ApiError: class extends Error {},
}));

const ROLE_ADVISOR = 'role-advisor';
const ROLE_INTERN = 'role-intern';

const role = (id: string, title: string, statuses: string[]) => ({
  ...mockRole,
  id,
  title,
  has_ashby_mapping: statuses.length > 0,
  ashby_mapping_statuses: statuses,
});

const ROLES = [
  role(ROLE_ADVISOR, 'Advisor Example', ['enabled', 'paused']),
  role(ROLE_INTERN, 'Intern Example', ['paused']),
];

const JOB_INDIA = 'aaaaaaaa-0000-4000-8000-000000000001';
const JOB_US = 'aaaaaaaa-0000-4000-8000-000000000002';
const JOB_INTERN = 'aaaaaaaa-0000-4000-8000-000000000003';
const JOB_R1 = 'aaaaaaaa-0000-4000-8000-000000000004';
const JOB_UNKNOWN = 'aaaaaaaa-0000-4000-8000-0000000000ff';

const JOBS = [
  { id: JOB_INDIA, name: 'Advisor - India', status: 'paused', role_id: ROLE_ADVISOR },
  { id: JOB_US, name: 'Advisor - US', status: 'enabled', role_id: ROLE_ADVISOR },
  // No saved name: reads as its role's title.
  { id: JOB_INTERN, name: null, status: 'paused', role_id: ROLE_INTERN },
  // No name, no role (an AI Interview mapping).
  { id: JOB_R1, name: null, status: 'enabled', role_id: null },
];

const cand = (
  id: string,
  name: string,
  roleId: string | null,
  jobId: string | null,
  jobStatus: 'enabled' | 'paused' | null,
  status = 'new',
) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  role_id: roleId,
  status,
  ashby_job_status: jobStatus,
  ashby_job_id: jobId,
});

const CANDIDATES = [
  cand('c1', 'Avery India', ROLE_ADVISOR, JOB_INDIA, 'paused'),
  cand('c2', 'Blake India', ROLE_ADVISOR, JOB_INDIA, 'paused', 'screened'),
  cand('c3', 'Casey States', ROLE_ADVISOR, JOB_US, 'enabled'),
  cand('c4', 'Devon Intern', ROLE_INTERN, JOB_INTERN, 'paused'),
  cand('c5', 'Emery Upload', null, null, null),
];

function Probe() {
  return <output data-testid="location">{useLocation().search}</output>;
}

function RecordProbe() {
  const state = useLocation().state as { listSearch?: string } | null;
  return <output data-testid="record-state">{state?.listSearch ?? ''}</output>;
}

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/candidates" element={<><CandidatesPage /><Probe /></>} />
        <Route path="/candidates/:id" element={<RecordProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const names = () =>
  Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map(
    (row) => row.querySelector('a')?.textContent ?? '',
  );

const location = () => screen.getByTestId('location').textContent ?? '';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue(ROLES);
  mockApi.listCandidates.mockResolvedValue(CANDIDATES);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: 3 }) });
});

describe('the dropdown lists Ashby jobs', () => {
  it('"All jobs", then every job by name; no name falls back to the role title, then "Unnamed Ashby job"', async () => {
    renderPage();
    await screen.findByText('Avery India');
    await screen.findByRole('button', { name: /^Filter by Ashby job/ });
    expect(await optionsOf(userEvent.setup(), /^Filter by Ashby job/)).toEqual([
      'All jobs',
      'Advisor - India',
      'Advisor - US',
      'Intern Example',
      'Unnamed Ashby job',
    ]);
    // The role dropdown is no longer offered.
    expect(screen.queryByRole('button', { name: /^Filter by role/ })).toBeNull();
  });

  it('tells apart two jobs that would read the same: role title first, then a number', async () => {
    mockApi.listCandidateAshbyJobs.mockResolvedValue({
      jobs: [
        { id: JOB_INDIA, name: 'Advisor', status: 'paused', role_id: ROLE_ADVISOR },
        { id: JOB_US, name: 'Advisor', status: 'enabled', role_id: ROLE_INTERN },
        { id: JOB_INTERN, name: 'Advisor', status: 'enabled', role_id: ROLE_INTERN },
      ],
    });
    renderPage();
    await screen.findByRole('button', { name: /^Filter by Ashby job/ });
    expect(await optionsOf(userEvent.setup(), /^Filter by Ashby job/)).toEqual([
      'All jobs',
      'Advisor (Advisor Example)',
      'Advisor (Intern Example)',
      'Advisor (Intern Example) · 2',
    ]);
  });

  it('says jobs, not roles: the search box label and the count beside it', async () => {
    renderPage();
    await screen.findByRole('button', { name: /^Filter by Ashby job/ });
    await userEvent.setup().click(screen.getByRole('button', { name: /^Filter by Ashby job/, expanded: false }));
    expect(screen.getByRole('combobox', { name: /Search jobs/ })).toBeInTheDocument();
    // The count counts the options, "All jobs" included (as "4 roles" did).
    expect(screen.getByText('5 jobs')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Search roles/ })).toBeNull();
  });
});

describe('choosing a job', () => {
  it('filters the loaded rows client-side and re-bases every figure, with no second list request', async () => {
    renderPage();
    await screen.findByText('Avery India');
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
    await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - India');

    expect(location()).toContain(`job=${JOB_INDIA}`);
    expect(names().sort()).toEqual(['Avery India', 'Blake India']);
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
    // Heading, footnote, status bar and chip re-base on the job, as on a role.
    expect(screen.getByRole('heading', { name: /All candidates/ })).toHaveTextContent('2 of 2');
    expect(
      screen.getByText('Across all 2 loaded candidates in Advisor - India, not the current filter.'),
    ).toBeInTheDocument();
    expect(stripFigure('new')).toBe('1');
    expect(stripFigure('screened')).toBe('1');
    expect(optionCount('Stage', 'new')).toBe('1');
    expect(optionCount('Stage', 'screened')).toBe('1');
    closeFilters();
    // The Active / Paused counts are inside the job too.
    const scope = screen.getByRole('group', { name: 'Filter by Ashby job status' });
    expect(within(scope).getByRole('button', { name: /^All/ })).toHaveTextContent('2');
    expect(within(scope).getByRole('button', { name: /^Active/ })).toHaveTextContent('0');
    expect(within(scope).getByRole('button', { name: /^Paused/ })).toHaveTextContent('2');

    // The chip removes it.
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Job: Advisor - India' }));
    expect(location()).not.toContain('job=');
    expect(names()).toHaveLength(5);
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
  });

  it('a role-less job filters by its own id, never by role', async () => {
    mockApi.listCandidates.mockResolvedValue([
      ...CANDIDATES,
      cand('c6', 'Finley Interview', null, JOB_R1, 'enabled'),
    ]);
    renderPage();
    await screen.findByText('Avery India');
    await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Unnamed Ashby job');
    expect(names()).toEqual(['Finley Interview']);
  });

  it('intersects with Active / Paused', async () => {
    renderPage(`/candidates?ashby=active&job=${JOB_INDIA}`);
    expect(await screen.findByText('No candidates match these filters')).toBeInTheDocument();
    const scope = screen.getByRole('group', { name: 'Filter by Ashby job status' });
    fireEvent.click(within(scope).getByRole('button', { name: /^Paused/ }));
    expect(names().sort()).toEqual(['Avery India', 'Blake India']);
    expect(location()).toContain(`job=${JOB_INDIA}`);
    expect(location()).toContain('ashby=paused');
  });

  it('"All jobs" clears the job', async () => {
    renderPage(`/candidates?job=${JOB_US}`);
    await screen.findByText('Casey States');
    await waitFor(() => expect(names()).toEqual(['Casey States']));
    await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'All jobs');
    expect(location()).not.toContain('job=');
    expect(names()).toHaveLength(5);
  });
});

describe('the job in the URL', () => {
  it('round-trips: a deep link applies it, and a record opened from the list carries it back', async () => {
    renderPage(`/candidates?job=${JOB_US}`);
    await screen.findByText('Casey States');
    await waitFor(() => expect(names()).toEqual(['Casey States']));
    expect(screen.getByRole('button', { name: 'Remove filter Job: Advisor - US' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Casey States' }));
    expect(await screen.findByTestId('record-state')).toHaveTextContent(`?job=${JOB_US}`);
  });

  it('a job that is not offered falls back to "All jobs" only once the jobs have loaded', async () => {
    const jobs = deferred<{ jobs: typeof JOBS }>();
    mockApi.listCandidateAshbyJobs.mockReturnValue(jobs.promise);
    renderPage(`/candidates?job=${JOB_UNKNOWN}`);
    // Candidates arrived, the jobs have not: the URL keeps the job, and the
    // list waits rather than flashing the unscoped set.
    await waitFor(() => expect(mockApi.listCandidates).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(location()).toContain(`job=${JOB_UNKNOWN}`);
    expect(screen.queryByText('Avery India')).toBeNull();
    jobs.resolve({ jobs: JOBS });
    await waitFor(() => expect(location()).not.toContain('job='));
    expect(await screen.findByText('Avery India')).toBeInTheDocument();
  });

  it('a job that is not offered never paints an empty list on its way out', async () => {
    // The reset is an effect, so one render happens with the unknown job still
    // in the URL. That render must filter on nothing, not on a job no row has.
    let sawEmpty = false;
    const observer = new MutationObserver(() => {
      if (/No candidates match these filters/.test(document.body.textContent ?? '')) sawEmpty = true;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    try {
      renderPage(`/candidates?job=${JOB_UNKNOWN}`);
      await waitFor(() => expect(location()).not.toContain('job='));
      await screen.findByText('Avery India');
      expect(names()).toHaveLength(5);
    } finally {
      observer.disconnect();
    }
    expect(sawEmpty).toBe(false);
  });

  it('anything but a canonical lower-case uuid is ignored', async () => {
    renderPage(`/candidates?job=${JOB_INDIA.toUpperCase()}`);
    await screen.findByText('Avery India');
    expect(names()).toHaveLength(5);
    expect(screen.queryByRole('button', { name: /^Remove filter Job:/ })).toBeNull();
  });
});

describe('?role= links keep working', () => {
  it('loads by role and shows a removable "Role:" chip; picking a job clears the role', async () => {
    mockApi.listCandidates.mockImplementation((roleId?: string) =>
      Promise.resolve(roleId ? CANDIDATES.filter((c) => c.role_id === roleId) : CANDIDATES),
    );
    renderPage(`/candidates?role=${ROLE_ADVISOR}`);
    await screen.findByText('Avery India');
    expect(mockApi.listCandidates).toHaveBeenCalledWith(ROLE_ADVISOR);
    expect(names()).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Remove filter Role: Advisor Example' })).toBeInTheDocument();

    await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - US');
    expect(location()).toContain(`job=${JOB_US}`);
    expect(location()).not.toContain('role=');
    await waitFor(() => expect(names()).toEqual(['Casey States']));
    expect(screen.queryByRole('button', { name: /^Remove filter Role:/ })).toBeNull();
  });

  it('the Role chip still clears the role', async () => {
    renderPage(`/candidates?role=${ROLE_ADVISOR}`);
    await screen.findByText('Avery India');
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Role: Advisor Example' }));
    expect(location()).not.toContain('role=');
  });
});

describe('Pipeline by role with a job chosen', () => {
  it('narrows to the job\'s role', async () => {
    renderPage(`/candidates?job=${JOB_INDIA}`);
    await screen.findByText('Avery India');
    await waitFor(() => expect(mockApi.getScreeningFunnel).toHaveBeenCalled());
    await screen.findByRole('button', { name: /^Show 1 role/ });
    const charted = mockApi.getScreeningFunnel.mock.calls.map((c) => (c[0] as { role_id: string }).role_id);
    // The panel charts the job's ROLE: a role-level funnel, every job of that role.
    expect(charted.at(-1)).toBe(ROLE_ADVISOR);
  });

  it('a role-less job leaves it as with no filter', async () => {
    renderPage(`/candidates?job=${JOB_R1}`);
    await screen.findByRole('button', { name: /^Show 2 roles/ });
    const charted = mockApi.getScreeningFunnel.mock.calls.map((c) => (c[0] as { role_id: string }).role_id);
    expect(new Set(charted)).toEqual(new Set([ROLE_ADVISOR, ROLE_INTERN]));
  });
});

describe('FALLBACK: the role dropdown, exactly as before', () => {
  it('when the jobs read fails (an older API answers 404), and a job in the URL is dropped', async () => {
    mockApi.listCandidateAshbyJobs.mockRejectedValue(new Error('404'));
    renderPage(`/candidates?job=${JOB_INDIA}`);
    await screen.findByText('Avery India');
    await screen.findByRole('button', { name: /^Filter by role/ });
    expect(screen.queryByRole('button', { name: /^Filter by Ashby job/ })).toBeNull();
    expect(await optionsOf(userEvent.setup(), /^Filter by role/)).toEqual([
      'All roles',
      'Advisor Example',
      'Intern Example',
    ]);
    await waitFor(() => expect(location()).not.toContain('job='));
    expect(names()).toHaveLength(5);
  });

  it('when the loaded rows do not carry ashby_job_id (an API older than the field)', async () => {
    mockApi.listCandidates.mockResolvedValue(
      CANDIDATES.map(({ ashby_job_id: _id, ...c }) => c),
    );
    renderPage(`/candidates?job=${JOB_INDIA}`);
    await screen.findByText('Avery India');
    await screen.findByRole('button', { name: /^Filter by role/ });
    expect(screen.queryByRole('button', { name: /^Filter by Ashby job/ })).toBeNull();
    await waitFor(() => expect(location()).not.toContain('job='));
    expect(names()).toHaveLength(5);
    // Picking a role still loads by role, as today.
    await pickOption(userEvent.setup(), /^Filter by role/, 'Intern Example');
    expect(location()).toContain(`role=${ROLE_INTERN}`);
    await waitFor(() => expect(mockApi.listCandidates).toHaveBeenLastCalledWith(ROLE_INTERN));
  });

  it('when the jobs read answers an EMPTY list (an interviewer who owns no job mapping)', async () => {
    // Interviewers are shown only the mappings they own, and admins make the
    // mappings. No jobs to offer must not mean no dropdown at all.
    mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
    renderPage(`/candidates?job=${JOB_INDIA}`);
    await screen.findByText('Avery India');
    await screen.findByRole('button', { name: /^Filter by role/ });
    expect(screen.queryByRole('button', { name: /^Filter by Ashby job/ })).toBeNull();
    expect(await optionsOf(userEvent.setup(), /^Filter by role/)).toEqual([
      'All roles',
      'Advisor Example',
      'Intern Example',
    ]);
    await waitFor(() => expect(location()).not.toContain('job='));
    expect(names()).toHaveLength(5);
  });
});
