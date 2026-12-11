/**
 * CandidatesPage — the rubric filter (0183, owner-approved picture "Variant A, pick a job first").
 *
 * Inside the Filters panel, directly under AI recommendation: with no job chosen one quiet line; with a
 * job, its agent's metrics, four ticks each with counts. Ticks narrow the list (any tick within a
 * metric, every metric), become chips, live in the URL, and are cleared with the job. A rating is only
 * read against the chosen job's agent and under the metric's current definition; ratings under an
 * earlier definition are not counted and the panel says how many. A job whose agent has no rubric says
 * so. Ratings that cannot be read leave a link's ticks in the URL, apply no filter, and say so.
 *
 * Every name, email and id here is made up.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pickOption } from '../components/design/__tests__/helpers';
import { closeFilters, filtersButton, openFilters } from '../test/candidateFilters';
import { funnelTotals } from '../test/funnel';
import { mockCandidate, mockRole } from '../test/helpers';
import { CandidatesPage } from './CandidatesPage';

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

const ROLE_SALES = 'role-sales';
const ROLE_SUPPORT = 'role-support';
const JOB_SALES = 'aaaaaaaa-0000-4000-8000-000000000001';
const JOB_SUPPORT = 'aaaaaaaa-0000-4000-8000-000000000002';
const JOB_MEET = 'aaaaaaaa-0000-4000-8000-000000000003';

const ROLES = [
  { ...mockRole, id: ROLE_SALES, title: 'Sales Advisor', agent_name: 'Asha · sales', has_ashby_mapping: true, ashby_mapping_statuses: ['enabled'] },
  { ...mockRole, id: ROLE_SUPPORT, title: 'Support Associate', agent_name: null, has_ashby_mapping: true, ashby_mapping_statuses: ['enabled'] },
];

/** Definition fingerprints, built from numbers. */
const def = (n: number) => n.toString(16).padStart(12, '0');
const D = { comm: def(1), commBefore: def(2), comp: def(3), stab: def(4), night: def(5), supComm: def(6), prof: def(7) };

const SALES_METRICS = [
  { key: 'communication', name: 'Communication', weight_pct: 50, retired: false, def: D.comm },
  { key: 'compensation_fit', name: 'Compensation fit', weight_pct: 25, retired: false, def: D.comp },
  { key: 'stability', name: 'Stability', weight_pct: 25, retired: false, def: D.stab },
  // Retired, and no Sales candidate carries it: not offered.
  { key: 'night_shift_fit', name: 'Night-shift fit', weight_pct: 20, retired: true, def: D.night },
];
const SUPPORT_METRICS = [
  { key: 'communication', name: 'Communication', weight_pct: 70, retired: false, def: D.supComm },
  { key: 'profile_relevance', name: 'Profile relevance', weight_pct: 30, retired: false, def: D.prof },
];

const JOBS = [
  { id: JOB_SALES, name: 'Sales Advisor India', status: 'enabled', role_id: ROLE_SALES, rubric_metrics: SALES_METRICS },
  { id: JOB_SUPPORT, name: 'Support Associate', status: 'enabled', role_id: ROLE_SUPPORT, rubric_metrics: SUPPORT_METRICS },
  { id: JOB_MEET, name: 'AI interview', status: 'enabled', role_id: null, rubric_metrics: [] },
];

type Ratings = Record<string, [1 | 2 | 3 | 4 | null, string]>;
const cand = (id: string, name: string, job: string, rec: 'advance' | 'hold' | 'reject' | null, rubric: { role: string; ratings: Ratings } | null) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  status: rec ? 'screened' : 'new',
  role_id: job === JOB_SUPPORT ? ROLE_SUPPORT : ROLE_SALES,
  ashby_job_status: 'enabled',
  ashby_job_id: job,
  latest_recommendation: rec,
  latest_score: rec ? 70 : null,
  review_state: rec ? 'not_reviewed' : null,
  reviewed_at: null,
  reviewed_by: null,
  rubric: rubric ? { role_id: rubric.role, ratings: rubric.ratings } : null,
});

const sales = (comm: 1 | 2 | 3 | 4 | null, comp: 1 | 2 | 3 | 4 | null, stab: 1 | 2 | 3 | 4 | null, commDef = D.comm) =>
  ({ role: ROLE_SALES, ratings: { communication: [comm, commDef], compensation_fit: [comp, D.comp], stability: [stab, D.stab] } as Ratings });
const ROWS = [
  cand('c1', 'Avery Sales', JOB_SALES, 'advance', sales(4, 3, 2)),
  cand('c2', 'Blake Sales', JOB_SALES, 'advance', sales(3, 1, null)),
  cand('c3', 'Casey Sales', JOB_SALES, 'hold', sales(4, 3, 3)),
  // On the Sales job, but scored on the SUPPORT agent's rubric: never matches a Sales metric.
  cand('c4', 'Devon Crossed', JOB_SALES, 'advance', { role: ROLE_SUPPORT, ratings: { communication: [4, D.supComm], profile_relevance: [4, D.prof] } }),
  // An older five-point (or legacy) screening: the API sends null.
  cand('c5', 'Emery Older', JOB_SALES, 'advance', null),
  cand('c6', 'Finley Support', JOB_SUPPORT, 'advance', { role: ROLE_SUPPORT, ratings: { communication: [4, D.supComm], profile_relevance: [2, D.prof] } }),
  cand('c7', 'Gray New', JOB_SALES, null, null),
  // On the Sales agent's rubric, but Communication under an EARLIER definition: never counted for it.
  cand('c8', 'Harper Earlier', JOB_SALES, 'advance', sales(4, 3, 2, D.commBefore)),
];

let seen: { path: string; state: unknown; search: string } = { path: '', state: null, search: '' };
function Probe() {
  const location = useLocation();
  seen = { path: location.pathname, state: location.state, search: location.search };
  return <output data-testid="location">{location.search}</output>;
}

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/candidates" element={<><CandidatesPage /><Probe /></>} />
        <Route path="/candidates/:id" element={<Probe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const names = () =>
  Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map((row) => row.querySelector('a')?.textContent ?? '');
const search = () => decodeURIComponent(screen.getByTestId('location').textContent ?? '');
const rubricGroup = () => within(openFilters()).getByRole('group', { name: 'Rubric' });
const queryRubricGroup = () => within(openFilters()).queryByRole('group', { name: 'Rubric' });
const metricGroup = (name: string) => within(rubricGroup()).getByRole('group', { name });
const tick = (metric: string, level: string) =>
  fireEvent.click(within(metricGroup(metric)).getByRole('checkbox', { name: `${metric}: ${level}` }));
const chips = () =>
  Array.from(document.querySelectorAll('[data-active-filters] [data-chip-remove]')).map((b) => b.getAttribute('aria-label'));

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue(ROLES);
  mockApi.listCandidates.mockResolvedValue(ROWS);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: ROWS.length }) });
});

describe('the Rubric group', () => {
  it('says to choose a job when none is chosen', async () => {
    renderPage();
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    expect(rubricGroup()).toHaveTextContent('Choose a job in the jobs list to filter by its rubric ratings.');
    expect(within(rubricGroup()).queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('sits directly under AI recommendation', async () => {
    renderPage(`/candidates?job=${JOB_SALES}`);
    await screen.findByText('Avery Sales');
    const panel = openFilters();
    const rec = within(panel).getByRole('group', { name: 'AI recommendation' });
    await waitFor(() => expect(within(panel).queryByRole('group', { name: 'Rubric' })).not.toBeNull());
    expect(rec.nextElementSibling).toBe(within(panel).getByRole('group', { name: 'Rubric' }));
  });

  it('shows the job agent\'s metrics with weights, four ticks each, and counts on the agent\'s rubric only', async () => {
    renderPage(`/candidates?job=${JOB_SALES}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    const group = rubricGroup();
    expect(group).toHaveTextContent('Asha · sales · rating out of 4');
    const metrics = within(group).getAllByRole('group').map((g) => g.getAttribute('data-rubric-metric'));
    // The retired metric no Sales candidate carries is not offered.
    expect(metrics).toEqual(['communication', 'compensation_fit', 'stability']);
    expect(metricGroup('Communication')).toHaveTextContent('50%');
    expect(within(metricGroup('Communication')).getAllByRole('checkbox').map((c) => c.getAttribute('aria-label')))
      .toEqual(['Communication: Poor', 'Communication: Average', 'Communication: Good', 'Communication: Excellent']);
    const count = (id: string) => group.querySelector(`[data-rubric-count="${id}"]`)?.textContent;
    // c1 4, c2 3, c3 4 on Sales; Devon (Support rubric), Emery (none) and Harper (an earlier Communication
    // definition) are not counted for Communication; Harper's Stability (current definition) is.
    expect([1, 2, 3, 4].map((l) => count(`communication:${l}`))).toEqual(['0', '0', '1', '2']);
    expect([1, 2, 3, 4].map((l) => count(`stability:${l}`))).toEqual(['0', '2', '1', '0']);
    expect(group).toHaveTextContent('Of 4 with a rubric on this job.');
    expect(group).toHaveTextContent('1 rated on an earlier version of this rubric are not counted.');
    // The weights read as the picture's: a checkbox is named by metric and rating, its count is its description.
    expect(within(metricGroup('Communication')).getByRole('checkbox', { name: 'Communication: Excellent' }))
      .toHaveAccessibleDescription('2 candidates');
  });

  it('narrows the list: any tick within a metric, every metric, with the recommendation; chips and the bubble follow', async () => {
    renderPage(`/candidates?job=${JOB_SALES}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    fireEvent.click(within(within(openFilters()).getByRole('group', { name: 'AI recommendation' })).getByRole('checkbox', { name: /Select/ }));
    tick('Communication', 'Good');
    tick('Communication', 'Excellent');
    await waitFor(() => expect(search()).toContain('rubric=communication:3.4'));
    closeFilters();
    // Select + Communication Good/Excellent: Avery (4), Blake (3); not Devon (other agent), not Emery (no
    // rubric), not Harper (Excellent, but under an earlier Communication definition).
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Blake Sales']));
    tick('Compensation fit', 'Good');
    closeFilters();
    await waitFor(() => expect(names()).toEqual(['Avery Sales']));
    expect(search()).toContain('rubric=communication:3.4;compensation_fit:3');
    expect(chips()).toEqual(expect.arrayContaining([
      'Remove filter Communication: Good, Excellent',
      'Remove filter Compensation fit: Good',
    ]));
    // Select + two metrics: three in the bubble.
    expect(filtersButton()).toHaveAccessibleName('Filters, 3 active');
  });

  it('removes one metric with its chip, and all of them with Clear all', async () => {
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4;stability:2')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(names()).toEqual(['Avery Sales']));
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Stability: Average' }));
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    expect(search()).toContain('rubric=communication:4');
    expect(search()).not.toContain('stability');
    fireEvent.click(within(openFilters()).getByRole('button', { name: 'Clear all filters in this panel' }));
    await waitFor(() => expect(search()).not.toContain('rubric='));
    expect(search()).toContain(`job=${JOB_SALES}`);
  });

  it('clears the ticks and their chips when the job changes or is cleared', async () => {
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(chips()).toContain('Remove filter Communication: Excellent'));
    await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Support Associate');
    await waitFor(() => expect(search()).toContain(`job=${JOB_SUPPORT}`));
    expect(search()).not.toContain('rubric=');
    expect(chips()).not.toContain('Remove filter Communication: Excellent');
    expect(names()).toEqual(['Finley Support']);
    // And clearing the job (its chip) clears ticks made on the new job.
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    tick('Communication', 'Excellent');
    await waitFor(() => expect(search()).toContain('rubric=communication:4'));
    closeFilters();
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Job: Support Associate' }));
    await waitFor(() => expect(search()).not.toContain('job='));
    expect(search()).not.toContain('rubric=');
  });

  it('never matches a candidate of another agent through a shared metric key', async () => {
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    expect(names()).not.toContain('Devon Crossed');
  });

  it('drops, by replace, a link\'s key the job\'s agent does not rate', async () => {
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4;profile_relevance:4')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(search()).not.toContain('profile_relevance'));
    expect(search()).toContain('rubric=communication:4');
    expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']);
  });

  it('drops a rubric that comes with no job', async () => {
    renderPage(`/candidates?rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(search()).not.toContain('rubric='));
    expect(names()).toContain('Gray New');
  });

  it('says so for a job whose agent has no rubric (an AI interview job), and drops a link\'s ticks there', async () => {
    renderPage(`/candidates?job=${JOB_MEET}&rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByRole('button', { name: /^Filters/ });
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    expect(rubricGroup()).toHaveTextContent("This job's agent has no rubric to filter by.");
    expect(within(rubricGroup()).queryAllByRole('checkbox')).toHaveLength(0);
    await waitFor(() => expect(search()).not.toContain('rubric='));
  });

  it('keeps a version that changed only a weight: the same definition still matches', async () => {
    mockApi.listCandidateAshbyJobs.mockResolvedValue({
      jobs: JOBS.map((job) => job.id === JOB_SALES
        ? { ...job, rubric_metrics: SALES_METRICS.map((m) => (m.key === 'communication' ? { ...m, weight_pct: 60 } : m)) }
        : job),
    });
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
  });

  it('a failed ratings read keeps a link\'s ticks, narrows nothing, says so; a good read on reload restores the filter', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS.map(({ rubric: _r, ...row }) => row));
    const first = renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(document.querySelector('[data-rubric-unavailable]')?.textContent).toBe('Rubric ratings are unavailable right now.'));
    // The list is not narrowed by a filter it cannot apply, and the ticks stay in the address.
    expect(names()).toContain('Emery Older');
    expect(search()).toContain('rubric=communication:4');
    expect(rubricGroup()).toHaveTextContent('Rubric ratings are unavailable right now.');
    expect(chips()).not.toContain('Remove filter Communication: Excellent');
    closeFilters();
    const kept = search();
    first.unmount();

    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage(`/candidates${kept}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    expect(chips()).toContain('Remove filter Communication: Excellent');
    expect(document.querySelector('[data-rubric-unavailable]')).toBeNull();
  });

  it('says ratings are unavailable when the jobs carry no rubric_metrics, and keeps the ticks', async () => {
    mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS.map(({ rubric_metrics: _m, ...job }) => job) });
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    expect(rubricGroup()).toHaveTextContent('Rubric ratings are unavailable right now.');
    expect(search()).toContain('rubric=communication:4');
    expect(names()).toContain('Emery Older');
  });
});

describe('"Next not reviewed" follows the rubric filter', () => {
  it('hands over only the rows the rubric filter lets through', async () => {
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    await userEvent.click(screen.getByRole('link', { name: 'Avery Sales' }));
    const queue = (seen.state as { reviewQueue?: { order: string[]; open: string[] } }).reviewQueue!;
    expect([...queue.order].sort()).toEqual(['c1', 'c3']);
    expect([...queue.open].sort()).toEqual(['c1', 'c3']);
  });
});
