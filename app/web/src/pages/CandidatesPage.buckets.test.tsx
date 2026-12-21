/**
 * CandidatesPage — candidate buckets: the Buckets dropdown, a checkbox on every row, and the selection bar.
 *
 * The selection lives in the page (not the address), so it survives a filter change; "Clear" and a
 * finished add empty it. An API without buckets (no `listBuckets`, or a refusal) shows no Buckets control, no
 * checkbox and no bar, and the table is the table it always was.
 *
 * Every name, email and id here is made up.
 */
import { render, screen, within, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import userEvent from '@testing-library/user-event';
import { CandidatesPage } from './CandidatesPage';
import { resetBucketsForTests } from '../lib/buckets';
import { mockCandidate, mockRole } from '../test/helpers';
import { funnelTotals } from '../test/funnel';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  getScreeningFunnel: vi.fn(),
  listBuckets: vi.fn(),
  editBucketMembers: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    listCandidates: (...args: any[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: any[]) => mockApi.listCandidateAshbyJobs(...args),
    getScreeningFunnel: (...args: any[]) => mockApi.getScreeningFunnel(...args),
    listBuckets: (...args: any[]) => mockApi.listBuckets(...args),
    editBucketMembers: (...args: any[]) => mockApi.editBucketMembers(...args),
    uploadResume: vi.fn(),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
  },
  ApiError: class extends Error {},
}));

const cand = (id: string, name: string) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  status: 'screened',
});

const ROWS = [cand('c1', 'Avery Example'), cand('c2', 'Blake Example'), cand('c3', 'Casey Example')];
const BUCKET = {
  id: 'b1',
  name: 'Strong on APIs',
  colour: 'terracotta',
  kind: 'picked',
  owner_name: 'Priya Nair',
  mine: true,
  size: 0,
  marked: 0,
  messages: 0,
  last_message_at: null,
  shared_with: 0,
  is_new: false,
  shared_at: null,
};

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/candidates" element={<CandidatesPage />} />
        <Route path="/buckets/:id" element={<p>bucket page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetBucketsForTests();
  mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'role-1', title: 'Advisor Example' }]);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: 3 }) });
  mockApi.listCandidates.mockResolvedValue(ROWS);
});

describe('with buckets on this API', () => {
  beforeEach(() => {
    mockApi.listBuckets.mockResolvedValue({ buckets: [BUCKET] });
  });

  it('draws the Buckets control, a checkbox per row and a select-all box, and no bar until something is ticked', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: /^Buckets, 1/ })).toBeInTheDocument();
    expect(await screen.findByRole('checkbox', { name: 'Select Avery Example' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select all on this page' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Selected candidates' })).not.toBeInTheDocument();
  });

  it('ticking shows the bar with the count; select-all takes the page; Clear empties it', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select Avery Example' }));
    const bar = screen.getByRole('region', { name: 'Selected candidates' });
    expect(within(bar).getByText('1 selected')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    expect(within(bar).getByText('3 selected')).toBeInTheDocument();
    await userEvent.click(within(bar).getByRole('button', { name: 'Clear' }));
    expect(screen.queryByRole('region', { name: 'Selected candidates' })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select Avery Example' })).not.toBeChecked();
  });

  it('the selection survives a filter that hides the row', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select Avery Example' }));
    await userEvent.type(screen.getByRole('searchbox'), 'casey');
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Select Avery Example' })).not.toBeInTheDocument());
    expect(within(screen.getByRole('region', { name: 'Selected candidates' })).getByText('1 selected')).toBeInTheDocument();
    await userEvent.clear(screen.getByRole('searchbox'));
    expect(await screen.findByRole('checkbox', { name: 'Select Avery Example' })).toBeChecked();
  });

  it('Add to bucket puts the selection in one of my buckets, says how many, and spends the selection', async () => {
    mockApi.editBucketMembers.mockResolvedValue({ added: 2, removed: 0, skipped: 0, size: 2 });
    renderPage();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select Avery Example' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Blake Example' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add to bucket' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Strong on APIs' }));
    expect(mockApi.editBucketMembers).toHaveBeenCalledWith('b1', { add: ['c1', 'c2'] });
    expect(await screen.findByText('Added 2 candidates to Strong on APIs.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Strong on APIs' })).toHaveAttribute('href', '/buckets/b1');
    expect(screen.queryByText('2 selected')).not.toBeInTheDocument();
  });
});

describe('on an API without buckets', () => {
  it('a 404 draws no Buckets control, no checkbox and no bar', async () => {
    mockApi.listBuckets.mockRejectedValue(Object.assign(new Error('not_found'), { status: 404 }));
    renderPage();
    expect(await screen.findByText('Avery Example')).toBeInTheDocument();
    await waitFor(() => expect(mockApi.listBuckets).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /^Buckets, / })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('an API object with no bucket methods at all draws none either, and no error', async () => {
    mockApi.listBuckets.mockImplementation(() => {
      throw new TypeError('api.listBuckets is not a function');
    });
    renderPage();
    expect(await screen.findByText('Avery Example')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
