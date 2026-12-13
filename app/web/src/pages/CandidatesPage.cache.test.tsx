/**
 * CandidatesPage, M045 S14: the legacy list, the roles and the Ashby jobs through the tab's data cache,
 * and a row's prefetch of its candidate's page (design 4b, 4c).
 *
 *  - A revisit inside the fresh window shows the held rows at once and makes no request.
 *  - Outside the cache's provider every mount reads again, exactly as before.
 *  - Retry still opens on the loading state and reads again.
 *  - A row warms its candidate's record after 100 ms of hover, and not again while it is fresh.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockCandidateDetail, mockRole } from '../test/helpers';
import { ApiError } from '../lib/api-client';
import { EMPTY_FUNNEL_TOTALS } from '../test/funnel';
import { createAppQueryClient } from '../lib/query/client';
import { PREFETCH_DELAY_MS, ROW_PREFETCH_DELAY_MS, resetPrefetchGuardForTests } from '../lib/query/intent';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  getCandidate: vi.fn(),
  uploadResume: vi.fn(),
  getScreeningFunnel: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: unknown[]) => mockApi.listRoles(...args),
    listCandidates: (...args: unknown[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: unknown[]) => mockApi.listCandidateAshbyJobs(...args),
    getCandidate: (...args: unknown[]) => mockApi.getCandidate(...args),
    uploadResume: (...args: unknown[]) => mockApi.uploadResume(...args),
    getScreeningFunnel: (...args: unknown[]) => mockApi.getScreeningFunnel(...args),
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
  mockCandidate,
  { ...mockCandidate, id: 'c-screened', name: 'Screened Sam', email: 'sam@example.com', status: 'screened', latest_recommendation: 'advance', latest_score: 82 },
];

let client: QueryClient;

function inRouter(ui: ReactNode) {
  return <MemoryRouter initialEntries={['/candidates']}>{ui}</MemoryRouter>;
}
const cached = (ui: ReactNode) => <QueryClientProvider client={client}>{inRouter(ui)}</QueryClientProvider>;

beforeEach(() => {
  vi.clearAllMocks();
  resetPrefetchGuardForTests();
  client = createAppQueryClient();
  mockApi.listRoles.mockResolvedValue([mockRole]);
  mockApi.listCandidates.mockResolvedValue(CANDIDATES);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.getCandidate.mockResolvedValue(mockCandidateDetail);
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
});

afterEach(() => {
  vi.useRealTimers();
  client.clear();
  resetPrefetchGuardForTests();
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

describe('the Candidates page and the data cache', () => {
  it('a revisit inside the fresh window shows the held rows at once and makes no request', async () => {
    const first = render(cached(<CandidatesPage />));
    await screen.findByRole('link', { name: 'Screened Sam' });
    await settle();
    first.unmount();

    render(cached(<CandidatesPage />));
    expect(screen.getByRole('link', { name: 'Screened Sam' })).toBeInTheDocument();
    expect(screen.queryByText('Loading candidates…')).toBeNull();
    await settle();
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
    expect(mockApi.listCandidateAshbyJobs).toHaveBeenCalledTimes(1);
  });

  it('outside the provider reads again on every mount, as before the cache', async () => {
    const first = render(inRouter(<CandidatesPage />));
    await screen.findByRole('link', { name: 'Screened Sam' });
    first.unmount();
    render(inRouter(<CandidatesPage />));
    await screen.findByRole('link', { name: 'Screened Sam' });
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(2);
  });

  it('Retry opens on the loading state and reads again', async () => {
    mockApi.listCandidates.mockRejectedValueOnce(new ApiError('service_unavailable', 503, 'service_unavailable'));
    render(cached(<CandidatesPage />));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("The candidate list couldn't load.");
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: 'Screened Sam' })).toBeInTheDocument();
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(2);
  });

  it('a row warms its candidate’s record after 300 ms of hover (not after a sidebar link’s 100 ms), once', async () => {
    render(cached(<CandidatesPage />));
    const link = await screen.findByRole('link', { name: 'Screened Sam' });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // A touch pointer and a touch-first device are refused by the guard itself (prefetch-guard.test.ts);
    // jsdom does not carry `pointerType` through React's synthetic pointer events.
    fireEvent.pointerEnter(link, { pointerType: 'mouse' });
    expect(ROW_PREFETCH_DELAY_MS).toBe(300);
    await act(async () => {
      vi.advanceTimersByTime(PREFETCH_DELAY_MS);
    });
    expect(mockApi.getCandidate).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(ROW_PREFETCH_DELAY_MS - PREFETCH_DELAY_MS - 10);
    });
    expect(mockApi.getCandidate).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(20);
    });
    await waitFor(() => expect(mockApi.getCandidate).toHaveBeenCalledWith('c-screened'));
    // A second hover inside the record's fresh window reads nothing more.
    fireEvent.pointerLeave(link);
    fireEvent.pointerEnter(link, { pointerType: 'mouse' });
    await act(async () => {
      vi.advanceTimersByTime(ROW_PREFETCH_DELAY_MS * 2);
    });
    await settle();
    expect(mockApi.getCandidate).toHaveBeenCalledTimes(1);
  });
});
