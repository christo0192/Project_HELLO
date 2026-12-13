/**
 * CandidateDetailPage, M045 S14: the record through the tab's data cache (design 4b-4d).
 *
 *  - A revisit inside the fresh window (15 s) shows the held record at once and makes no request for
 *    it, its notes, its appeals or its Ashby workflow. The phone cycles read is AUDITED (a row per
 *    read), so it is still made on every visit, one audit row per real view.
 *  - Adding a note reads the notes again, and nothing else.
 *  - A refusal (403) or "not found" behind a held record shows the error state: never the old data.
 *  - A failed refresh for another reason keeps the held record, as the silent refresh always did.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CandidateDetailPage } from './CandidateDetailPage';
import { mockCandidateDetail, mockSessionDetail } from '../test/helpers';
import { INTERVIEWER, signedIn } from '../test/signed-in';
import { ApiError } from '../lib/api-client';
import { createAppQueryClient } from '../lib/query/client';
import { queryKeys, queryPrefix } from '../lib/query/keys';

const mockApi = {
  getCandidate: vi.fn(),
  getMe: vi.fn(),
  listRoles: vi.fn(),
  getCandidatePhoneScreenings: vi.fn(),
  getPhoneSlots: vi.fn(),
  listSessionNotes: vi.fn(),
  getRecordingDownloadUrl: vi.fn(),
  listNotes: vi.fn(),
  addNote: vi.fn(),
  listAppeals: vi.fn(),
  issueAppealGrant: vi.fn(),
  exportReportAudit: vi.fn(),
  startLiveKitScreening: vi.fn(),
  issueLiveKitInvite: vi.fn(),
  getSession: vi.fn(),
  getCandidateAshbyWorkflow: vi.fn(),
  listR1Rounds: vi.fn(),
  getR1Availability: vi.fn(),
  getCandidatePhoneAttempts: vi.fn(),
  getAttemptRecordingDownloadUrl: vi.fn(),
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
const RECORD_KEY = () => queryKeys.candidate(queryPrefix(null, INTERVIEWER.role), 'candidate-1');

beforeEach(() => {
  vi.clearAllMocks();
  client = createAppQueryClient();
  signedIn.me = INTERVIEWER;
  mockApi.getCandidatePhoneScreenings.mockResolvedValue({ ok: true, enabled: true, cycles: [], current_cycle: null });
  mockApi.getPhoneSlots.mockResolvedValue({ ok: true, enabled: false, slots: [] });
  mockApi.listSessionNotes.mockResolvedValue({ notes: [] });
  mockApi.listRoles.mockResolvedValue([]);
  mockApi.getCandidate.mockResolvedValue(mockCandidateDetail);
  mockApi.getSession.mockResolvedValue(mockSessionDetail);
  mockApi.listNotes.mockResolvedValue({ notes: [] });
  mockApi.addNote.mockResolvedValue({ id: 'n1' });
  mockApi.listAppeals.mockResolvedValue({ appeals: [] });
  mockApi.listR1Rounds.mockResolvedValue({ rounds: [] });
  mockApi.getR1Availability.mockResolvedValue({ state: 'disabled', hold_minutes: 55 });
  mockApi.getCandidatePhoneAttempts.mockResolvedValue({ attempts: [], next_cursor: null });
  mockApi.getCandidateAshbyWorkflow.mockResolvedValue({ ok: true, workflow: null });
  mockApi.startLiveKitScreening.mockRejectedValue(new Error('mock'));
});

afterEach(() => {
  expect(mockApi.getMe).not.toHaveBeenCalled();
  signedIn.me = null;
  client.clear();
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

describe('the candidate page and the data cache', () => {
  it('a revisit inside the fresh window shows the held record at once and asks only the audited read again', async () => {
    const first = renderPage('?tab=profile');
    await screen.findByRole('heading', { level: 1, name: NAME });
    await waitFor(() => expect(mockApi.getCandidatePhoneScreenings).toHaveBeenCalledTimes(1));
    await settle();
    first.unmount();

    renderPage('?tab=profile');
    // At once: no loading state in between.
    expect(screen.getByRole('heading', { level: 1, name: NAME })).toBeInTheDocument();
    expect(screen.queryByText('Loading candidate…')).toBeNull();
    await settle();
    expect(mockApi.getCandidate).toHaveBeenCalledTimes(1);
    expect(mockApi.listNotes).toHaveBeenCalledTimes(1);
    expect(mockApi.listAppeals).toHaveBeenCalledTimes(1);
    expect(mockApi.getCandidateAshbyWorkflow).toHaveBeenCalledTimes(1);
    // AUDITED: one read per real view.
    await waitFor(() => expect(mockApi.getCandidatePhoneScreenings).toHaveBeenCalledTimes(2));
  });

  it('adding a note reads the notes again, and nothing else', async () => {
    renderPage('?tab=profile');
    await screen.findByRole('heading', { level: 1, name: NAME });
    await settle();
    const counts = () => [mockApi.getCandidate, mockApi.listAppeals, mockApi.getCandidatePhoneScreenings, mockApi.getCandidateAshbyWorkflow].map((fn) => fn.mock.calls.length);
    const before = counts();
    mockApi.listNotes.mockResolvedValue({ notes: [{ id: 'n1', note: 'Called back', created_at: '2026-12-01T00:00:00Z' }] });
    await userEvent.type(screen.getByLabelText('Add a note'), 'Called back');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(mockApi.listNotes).toHaveBeenCalledTimes(2));
    await settle();
    expect(counts()).toEqual(before);
    expect(mockApi.addNote).toHaveBeenCalledWith('candidate-1', 'Called back');
  });

  // What GET /api/candidates/:id answers someone who lost access: 404 for an interviewer the candidate is
  // no longer scoped to (owner or role change), 403 or 401 from the sign-in checks (a revoked shared link,
  // a removed allowlist entry).
  it.each([
    ['refused (403)', new ApiError('access_denied', 403)],
    ['not found (404)', new ApiError('Candidate not found', 404)],
    ['signed out (401)', new ApiError('unauthorized', 401)],
  ])('a record read %s behind a held record shows the error state, and the record is forgotten', async (_what, failure) => {
    const first = renderPage();
    await screen.findByRole('heading', { level: 1, name: NAME });
    mockApi.getCandidate.mockRejectedValue(failure);
    await act(async () => {
      await client.invalidateQueries({ queryKey: RECORD_KEY(), exact: true }).catch(() => undefined);
    });
    expect(await screen.findByText(failure.message)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: NAME })).toBeNull();
    // Still watched: held (removing it now would make the page ask again at once).
    first.unmount();
    expect(client.getQueryState(RECORD_KEY())).toBeUndefined();
    // The next visit paints nothing held: it opens on the loading state and reads again.
    mockApi.getCandidate.mockReturnValue(new Promise(() => undefined));
    renderPage();
    expect(screen.getByText('Loading candidate…')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: NAME })).toBeNull();
  });

  it('a refresh that fails for another reason keeps the held record', async () => {
    renderPage();
    await screen.findByRole('heading', { level: 1, name: NAME });
    mockApi.getCandidate.mockRejectedValue(new ApiError('service_unavailable', 503));
    await act(async () => {
      await client.invalidateQueries({ queryKey: RECORD_KEY(), exact: true });
    });
    await settle();
    expect(screen.getByRole('heading', { level: 1, name: NAME })).toBeInTheDocument();
    expect(mockApi.getCandidate).toHaveBeenCalledTimes(2);
  });
});
