/**
 * CandidateDetailPage, M045 S13: fewer requests on one page open.
 *
 *  1. `role_title`: a newer API answers the role's title with the candidate, and the page then makes
 *     no `/api/roles` request (the whole roles list, to show one title). An older API leaves the field
 *     out, and the page reads the list as before. A null title (this person may not see the role) is
 *     shown as no role, with no list read.
 *  2. `/ashby-workflow` once: the page and the Profile tab's card (every tab panel is mounted at once)
 *     each asked for the same workflow; the card now shows the page's read.
 *  3. `/phone-attempts`: the page's history (all calls) and the Phone screening tab's legs of the
 *     selected session are two different reads (the legs carry a `session_id` filter the server
 *     binds by consent or recording evidence); each is made once.
 *
 * Who is asking comes from the sign-in check (`signedIn.me`, M045 S8 / #557); the page never asks
 * GET /api/me itself, and every test here checks that.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CandidateDetailPage } from './CandidateDetailPage';
import { mockCandidateDetail, mockSessionDetail } from '../test/helpers';
import { ADMIN, INTERVIEWER, SHARED_VIEWER, VIEWER, signedIn } from '../test/signed-in';

const mockApi = {
  getCandidate: vi.fn(),
  // Never called: the page reads who is asking from the sign-in check (asserted after each test).
  getMe: vi.fn(),
  listRoles: vi.fn(),
  // The Profile tab's phone card (staff above viewer) reads these.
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
  getCandidateHikuReview: vi.fn().mockResolvedValue({ state: 'none' }),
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

// M045 S8: who is asking, from the sign-in check (lib/auth hooks derived from `signedIn.me`).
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
  const makeQuery = () => {
    const q: any = {};
    q.select = () => q;
    q.eq = () => q;
    q.order = () => q;
    q.limit = () => Promise.resolve({ data: null, error: null });
    return q;
  };
  return { supabase: { from: () => makeQuery(), channel: () => makeChannel(), removeChannel: () => {} } };
});

const ASHBY_WORKFLOW = {
  lifecycle: 'completed',
  terminalState: null,
  ingestionState: null,
  operations: [],
  sessionStatus: 'completed',
  updatedAt: null,
  ashbyProfileUrl: 'https://app.ashbyhq.com/candidates/00000000-0000-4000-8000-000000000001',
};

function renderPage(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/candidates/candidate-1${search}`]}>
      <Routes>
        <Route path="/candidates/:id" element={<CandidateDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  signedIn.me = VIEWER;
  mockApi.getCandidatePhoneScreenings.mockResolvedValue({ ok: true, enabled: true, cycles: [], current_cycle: null });
  mockApi.getPhoneSlots.mockResolvedValue({ ok: true, enabled: false, slots: [] });
  mockApi.listSessionNotes.mockResolvedValue({ notes: [] });
  mockApi.listRoles.mockResolvedValue([{ id: 'role-1', title: 'Sales Advisor (from the list)' }]);
  mockApi.getCandidate.mockResolvedValue(mockCandidateDetail);
  mockApi.getSession.mockResolvedValue(mockSessionDetail);
  mockApi.listNotes.mockResolvedValue({ notes: [] });
  mockApi.listAppeals.mockResolvedValue({ appeals: [] });
  mockApi.listR1Rounds.mockResolvedValue({ rounds: [] });
  mockApi.getR1Availability.mockResolvedValue({ state: 'disabled', hold_minutes: 55 });
  mockApi.getCandidatePhoneAttempts.mockResolvedValue({ attempts: [], next_cursor: null });
  mockApi.getCandidateAshbyWorkflow.mockResolvedValue({ ok: true, workflow: ASHBY_WORKFLOW });
  mockApi.startLiveKitScreening.mockRejectedValue(new Error('mock'));
});

afterEach(() => {
  expect(mockApi.getMe).not.toHaveBeenCalled();
  signedIn.me = null;
});

const withRole = (extra: Record<string, unknown>) => ({
  ...mockCandidateDetail,
  candidate: { ...mockCandidateDetail.candidate, role_id: 'role-1' },
  ...extra,
});

describe.each([['admin', ADMIN], ['interviewer', INTERVIEWER]] as const)('the role title, signed in as %s', (_name, me) => {
  beforeEach(() => {
    signedIn.me = me;
  });

  it('uses role_title from the candidate answer and never reads the roles list', async () => {
    mockApi.getCandidate.mockResolvedValue(withRole({ role_title: 'Sales Advisor' }));
    renderPage('?tab=profile');
    expect(await screen.findByText('Sales Advisor', { ignore: 'dd' })).toBeInTheDocument();
    expect(screen.queryByText('Sales Advisor (from the list)')).not.toBeInTheDocument();
    expect(mockApi.listRoles).not.toHaveBeenCalled();
  });

  it('reads the roles list, as before, from an older API that does not answer role_title', async () => {
    mockApi.getCandidate.mockResolvedValue(withRole({}));
    renderPage('?tab=profile');
    expect(await screen.findByText('Sales Advisor (from the list)', { ignore: 'dd' })).toBeInTheDocument();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
  });

  it('shows no role, and reads no list, when the API says this person may not see it (null)', async () => {
    mockApi.getCandidate.mockResolvedValue(withRole({ role_title: null }));
    renderPage('?tab=profile');
    await screen.findByText('Jane Doe');
    await waitFor(() => expect(mockApi.getCandidateAshbyWorkflow).toHaveBeenCalled());
    expect(screen.queryByText(/Sales Advisor/)).not.toBeInTheDocument();
    expect(mockApi.listRoles).not.toHaveBeenCalled();
  });
});

describe('the role title for a shared viewer (M039)', () => {
  beforeEach(() => {
    signedIn.me = SHARED_VIEWER;
  });

  it.each([
    ['answered', { role_title: 'Sales Advisor' }],
    ['null', { role_title: null }],
    ['absent (an older API)', {}],
  ])('shows no role and reads no roles list when role_title is %s', async (_case, extra) => {
    mockApi.getCandidate.mockResolvedValue(withRole(extra));
    renderPage('?tab=phone');
    await screen.findByText('Jane Doe');
    await waitFor(() => expect(mockApi.getCandidateAshbyWorkflow).toHaveBeenCalled());
    expect(screen.queryByText(/Sales Advisor/)).not.toBeInTheDocument();
    expect(mockApi.listRoles).not.toHaveBeenCalled();
    // No Profile tab for a shared viewer.
    expect(screen.queryByRole('tab', { name: 'Profile' })).not.toBeInTheDocument();
  });
});

describe('requests on one page open', () => {
  it('asks for the Ashby workflow once, and the Profile card shows that read', async () => {
    renderPage('?tab=profile');
    await screen.findByText('Jane Doe');
    // The card renders the workflow the page read: its heading appears with the lifecycle.
    expect(await screen.findByText('Ashby screening pipeline')).toBeInTheDocument();
    await waitFor(() => expect(mockApi.getCandidateAshbyWorkflow).toHaveBeenCalledTimes(1));
    expect(mockApi.getCandidateAshbyWorkflow).toHaveBeenCalledWith('candidate-1');
  });

  it('keeps the card\'s readings of the shared read: no link renders no card', async () => {
    mockApi.getCandidateAshbyWorkflow.mockResolvedValue({ ok: true, workflow: null });
    renderPage('?tab=profile');
    await screen.findByText('Jane Doe');
    await waitFor(() => expect(screen.queryByText('Ashby screening pipeline')).not.toBeInTheDocument());
    expect(mockApi.getCandidateAshbyWorkflow).toHaveBeenCalledTimes(1);
  });

  it('keeps the card\'s readings of the shared read: a 404 renders no card, a 500 the sanitized line', async () => {
    const { ApiError } = await import('../api');
    mockApi.getCandidateAshbyWorkflow.mockRejectedValue(new ApiError('Not found', 404));
    const first = renderPage('?tab=profile');
    await screen.findByText('Jane Doe');
    await waitFor(() => expect(screen.queryByText('Ashby screening pipeline')).not.toBeInTheDocument());
    first.unmount();

    mockApi.getCandidateAshbyWorkflow.mockRejectedValue(new ApiError('Internal server error', 500));
    renderPage('?tab=profile');
    await screen.findByText('Jane Doe');
    expect(await screen.findByText('Ashby screening status is unavailable right now.')).toBeInTheDocument();
  });

  it('makes each phone-attempts read once: the page\'s history, and the selected session\'s legs', async () => {
    mockApi.getCandidate.mockResolvedValue({
      ...mockCandidateDetail,
      sessions: mockCandidateDetail.sessions.map((s: Record<string, unknown>) => ({ ...s, mode: 'live' })),
    });
    renderPage('?tab=phone');
    await screen.findByText('Jane Doe');
    await waitFor(() => expect(mockApi.getCandidatePhoneAttempts).toHaveBeenCalledTimes(2));
    const calls = mockApi.getCandidatePhoneAttempts.mock.calls;
    // The history: every call of the candidate, no session filter.
    expect(calls.filter((call) => call[2] === undefined)).toHaveLength(1);
    // The legs of the selected session, bound by the server to that session.
    expect(calls.filter((call) => call[2] !== undefined && (call[2] as { sessionId?: string }).sessionId)).toHaveLength(1);
  });
});
