/**
 * CandidateDetailPage (M047): Hiku's review is read only for an admin or an interviewer, and only while the Phone
 * screening tab is open; a shared viewer and a viewer never ask for it. All people and words are invented.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CandidateDetailPage } from './CandidateDetailPage';
import { mockCandidateDetail, mockSessionDetail } from '../test/helpers';
import { ADMIN, INTERVIEWER, SHARED_VIEWER, VIEWER, signedIn } from '../test/signed-in';
import { createAppQueryClient } from '../lib/query/client';

const mockApi = {
  getCandidate: vi.fn(),
  getRecordingDownloadUrl: vi.fn(),
  listRoles: vi.fn(),
  getCandidatePhoneScreenings: vi.fn(),
  getPhoneSlots: vi.fn(),
  listSessionNotes: vi.fn(),
  listNotes: vi.fn(),
  listAppeals: vi.fn(),
  getSession: vi.fn(),
  getCandidateAshbyWorkflow: vi.fn(),
  listR1Rounds: vi.fn(),
  getR1Availability: vi.fn(),
  getCandidatePhoneAttempts: vi.fn(),
  getAttemptRecordingDownloadUrl: vi.fn(),
  getCandidateHikuReview: vi.fn(),
};

vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_target, prop: string) => (prop in mockApi
      ? (...args: unknown[]) => (mockApi as Record<string, (...a: unknown[]) => unknown>)[prop](...args)
      : undefined),
  }),
  ApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) {
      super(m);
      this.status = s;
    }
  },
}));

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);

vi.mock('../lib/supabase', () => {
  const makeChannel = () => {
    const channel: any = {};
    channel.on = () => channel;
    channel.subscribe = () => 'mock-sub';
    return channel;
  };
  return { supabase: { channel: () => makeChannel(), removeChannel: () => {} } };
});

let client: QueryClient;

function renderPage(search = '') {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/candidates/candidate-1${search}`]}>
        <Routes>
          <Route path="/candidates/:id" element={<CandidateDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const NAME = mockCandidateDetail.candidate.name;

beforeEach(() => {
  vi.clearAllMocks();
  client = createAppQueryClient();
  signedIn.me = ADMIN;
  mockApi.getCandidatePhoneScreenings.mockResolvedValue({ ok: true, enabled: true, cycles: [], current_cycle: null });
  mockApi.getPhoneSlots.mockResolvedValue({ ok: true, enabled: false, slots: [] });
  mockApi.listSessionNotes.mockResolvedValue({ notes: [] });
  mockApi.listRoles.mockResolvedValue([]);
  mockApi.getCandidate.mockResolvedValue(mockCandidateDetail);
  mockApi.getSession.mockResolvedValue(mockSessionDetail);
  mockApi.listNotes.mockResolvedValue({ notes: [] });
  mockApi.listAppeals.mockResolvedValue({ appeals: [] });
  mockApi.listR1Rounds.mockResolvedValue({ rounds: [] });
  mockApi.getR1Availability.mockResolvedValue({ state: 'disabled', hold_minutes: 55 });
  mockApi.getCandidatePhoneAttempts.mockResolvedValue({ attempts: [], next_cursor: null });
  mockApi.getCandidateAshbyWorkflow.mockResolvedValue({ ok: true, workflow: null });
  mockApi.getCandidateHikuReview.mockResolvedValue({
    state: 'review', stale: false, reviewed_at: '2026-12-19T10:00:00.000Z', confidence: 'high',
    confidence_basis: {}, verdict_shown: false, summary: 'Invented summary.', metrics: [], criteria: [], quotes_dropped: 0, model: null,
  });
});

afterEach(() => {
  signedIn.me = null;
  client.clear();
});

describe('Hiku review on the candidate page', () => {
  it('shows the panel to an admin on the Phone screening tab', async () => {
    renderPage();
    await screen.findByRole('heading', { level: 1, name: NAME });
    expect(await screen.findByRole('heading', { name: "Hiku’s review" })).toBeInTheDocument();
    expect(mockApi.getCandidateHikuReview).toHaveBeenCalledWith('candidate-1');
  });

  it('shows it to an interviewer in the same way', async () => {
    signedIn.me = INTERVIEWER;
    renderPage();
    await screen.findByRole('heading', { level: 1, name: NAME });
    expect(await screen.findByRole('heading', { name: "Hiku’s review" })).toBeInTheDocument();
    expect(mockApi.getCandidateHikuReview).toHaveBeenCalledWith('candidate-1');
  });

  it.each([
    ['a viewer', VIEWER],
    ['a shared viewer', SHARED_VIEWER],
  ])('does not ask for it for %s', async (_who, me) => {
    signedIn.me = me;
    renderPage();
    await screen.findByRole('heading', { level: 1, name: NAME });
    await new Promise((r) => setTimeout(r, 40));
    expect(mockApi.getCandidateHikuReview).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: "Hiku’s review" })).toBeNull();
  });

  it('does not ask for it while another tab is open', async () => {
    renderPage('?tab=profile');
    await screen.findByRole('heading', { level: 1, name: NAME });
    await new Promise((r) => setTimeout(r, 40));
    expect(mockApi.getCandidateHikuReview).not.toHaveBeenCalled();
  });

  it('shows nothing when the route answers none', async () => {
    mockApi.getCandidateHikuReview.mockResolvedValue({ state: 'none' });
    renderPage();
    await screen.findByRole('heading', { level: 1, name: NAME });
    await waitFor(() => expect(mockApi.getCandidateHikuReview).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('heading', { name: "Hiku’s review" })).toBeNull();
  });
});
