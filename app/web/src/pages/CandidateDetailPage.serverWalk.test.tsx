/**
 * M045 S11: the candidate page's "Next not reviewed" in SERVER mode. The list hands over its QUERY
 * (`listQuery`), not id lists; the page asks `/api/candidates/review-next` for the target and the count,
 * and asks again after a mark or unmark. A history entry holding #551's id lists keeps the legacy walk;
 * with neither there is no link.
 *
 * The setup above the tests is the legacy walk's (CandidateDetailPage.nextNotReviewed.test.tsx). Every
 * name, email and id here is made up.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CandidateDetailRoute } from './CandidateDetailPage';
import { mockAssessment, mockCandidate, mockCandidateDetail, mockSession, mockSessionDetail } from '../test/helpers';
import { ADMIN, SHARED_VIEWER, signedIn } from '../test/signed-in';

// M045 S8: who is asking (and whether they are a shared viewer) comes from the sign-in check.
vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);

const mockApi = {
  markPhoneReviewed: vi.fn(),
  unmarkPhoneReviewed: vi.fn(),
  getCandidate: vi.fn(),
  // The Profile card shows the role a candidate applied for, which the detail
  // payload does not carry — the page resolves it from the roles list.
  listRoles: vi.fn(),
  getMe: vi.fn(),
  getCandidatePhoneScreenings: vi.fn(),
  getPhoneSlots: vi.fn(),
  scheduleCandidatePhoneAppointment: vi.fn().mockResolvedValue({
    ok: true, appointment_id: 'appointment-1', version: 1, engagement_state: 'scheduled',
    prereqs_pending: false, superseded_appointment_id: null,
  }),
  rescheduleCandidatePhoneAppointment: vi.fn().mockResolvedValue({
    ok: true, appointment_id: 'appointment-1', version: 2, engagement_state: 'scheduled',
    prereqs_pending: false, superseded_appointment_id: 'appointment-0',
  }),
  cancelCandidatePhoneAppointment: vi.fn().mockResolvedValue({
    ok: true, appointment_id: 'appointment-1', version: 2, already_cancelled: false,
  }),
  requestPhoneRescreen: vi.fn().mockResolvedValue({ ok: true, status: 'ok', cycle_number: 2 }),
  verifyCandidatePhone: vi.fn().mockResolvedValue({ ok: true }),
  getRecordingDownloadUrl: vi.fn(),
  getSession: vi.fn(),
  listNotes: vi.fn().mockResolvedValue({ notes: [] }),
  addNote: vi.fn().mockResolvedValue({ id: 'n1' }),
  listAppeals: vi.fn().mockResolvedValue({ appeals: [] }),
  issueAppealGrant: vi.fn().mockResolvedValue({
    appeal_grant_token: 'c'.repeat(64),
    expires_at: '2999-01-01T00:00:00.000Z',
  }),
  exportReportAudit: vi.fn().mockResolvedValue(undefined),
  // Default: this candidate is not Ashby-linked, so the read-only Ashby
  // pipeline card contributes nothing to the Overview.
  getCandidateAshbyWorkflow: vi.fn().mockResolvedValue({ ok: true, workflow: null }),
  getCandidateHikuReview: vi.fn().mockResolvedValue({ state: 'none' }),
  // The R1 card reads the candidate's rounds and whether R1 can take a send.
  // R1 off with no rounds is the quiet default; R1Section.test.tsx covers the rest.
  listR1Rounds: vi.fn().mockResolvedValue({ rounds: [] }),
  getR1Availability: vi.fn().mockResolvedValue({ state: 'disabled', hold_minutes: 55 }),
  requestCandidatePhoneCall: vi.fn().mockResolvedValue({ ok: true, status: 'requested' }),
  releaseCandidatePhoneDuplicateHold: vi.fn().mockResolvedValue({
    ok: true, status: 'released', engagement_id: 'engagement-1', prerequisite_status: 'eligible',
  }),
};

vi.mock('../api', () => ({
  api: {
    getCandidate: (...args: any[]) => mockApi.getCandidate(...args),
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    getMe: (...args: any[]) => mockApi.getMe(...args),
    getCandidatePhoneScreenings: (...args: any[]) => mockApi.getCandidatePhoneScreenings(...args),
    getPhoneSlots: (...args: any[]) => mockApi.getPhoneSlots(...args),
    scheduleCandidatePhoneAppointment: (...args: any[]) => mockApi.scheduleCandidatePhoneAppointment(...args),
    rescheduleCandidatePhoneAppointment: (...args: any[]) => mockApi.rescheduleCandidatePhoneAppointment(...args),
    cancelCandidatePhoneAppointment: (...args: any[]) => mockApi.cancelCandidatePhoneAppointment(...args),
    requestPhoneRescreen: (...args: any[]) => mockApi.requestPhoneRescreen(...args),
    verifyCandidatePhone: (...args: any[]) => mockApi.verifyCandidatePhone(...args),
    getRecordingDownloadUrl: (...args: any[]) => mockApi.getRecordingDownloadUrl(...args),
    getSession: (...args: any[]) => mockApi.getSession(...args),
    listNotes: (...args: any[]) => mockApi.listNotes(...args),
    addNote: (...args: any[]) => mockApi.addNote(...args),
    listAppeals: (...args: any[]) => mockApi.listAppeals(...args),
    issueAppealGrant: (...args: any[]) => mockApi.issueAppealGrant(...args),
    exportReportAudit: (...args: any[]) => mockApi.exportReportAudit(...args),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
    listCandidates: vi.fn().mockResolvedValue([]),
    getCandidateAshbyWorkflow: (...args: any[]) => mockApi.getCandidateAshbyWorkflow(...args),
    getCandidateHikuReview: (...args: any[]) => mockApi.getCandidateHikuReview(...args),
    listR1Rounds: (...args: any[]) => mockApi.listR1Rounds(...args),
    getR1Availability: (...args: any[]) => mockApi.getR1Availability(...args),
    requestCandidatePhoneCall: (...args: any[]) => mockApi.requestCandidatePhoneCall(...args),
    releaseCandidatePhoneDuplicateHold: (...args: any[]) => mockApi.releaseCandidatePhoneDuplicateHold(...args),
    markPhoneReviewed: (...args: any[]) => mockApi.markPhoneReviewed(...args),
    unmarkPhoneReviewed: (...args: any[]) => mockApi.unmarkPhoneReviewed(...args),
    listSessionNotes: vi.fn().mockResolvedValue({ notes: [] }),
  },
  ApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) {
      super(m);
      this.status = s;
    }
  },
}));

/**
 * A realtime client that behaves like realtime-js where it matters here, so a
 * test can deliver the INSERT a new call session produces:
 *   - `channel(topic)` returns the channel ALREADY registered under that
 *     topic, if there is one (RealtimeClient.channel does exactly this);
 *   - `removeChannel` starts a leave and does NOT unregister the channel —
 *     the real client only drops it once the leave round-trip completes, and
 *     in a test that round-trip never happens;
 *   - a leaving channel delivers nothing.
 * Hoisted: `vi.mock` factories run before imports.
 */
interface MockChannel {
  topic: string;
  leaving: boolean;
  handlers: Array<(payload: unknown) => void>;
  on: (type: string, filter: unknown, handler: (payload: unknown) => void) => MockChannel;
  subscribe: () => MockChannel;
}
const realtime = vi.hoisted(() => ({
  channels: new Map<string, MockChannel>(),
  /** Every topic `channel()` was asked for, in order. */
  requested: [] as string[],
  reset() {
    this.channels.clear();
    this.requested.length = 0;
  },
}));

vi.mock('../lib/supabase', () => {
  const makeChannel = (topic: string): MockChannel => {
    const channel: MockChannel = {
      topic,
      leaving: false,
      handlers: [],
      on: (_type, _filter, handler) => {
        channel.handlers.push(handler);
        return channel;
      },
      // realtime-js returns the channel itself, and callers keep THAT.
      subscribe: () => channel,
    };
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
  return {
    supabase: {
      from: () => makeQuery(),
      channel: (topic: string) => {
        realtime.requested.push(topic);
        const existing = realtime.channels.get(topic);
        if (existing) return existing;
        const created = makeChannel(topic);
        realtime.channels.set(topic, created);
        return created;
      },
      removeChannel: (channel: MockChannel) => {
        channel.leaving = true;
        return Promise.resolve('ok');
      },
    },
  };
});

let seen: { path: string; state: unknown } = { path: '', state: null };
function Probe() {
  const location = useLocation();
  seen = { path: `${location.pathname}${location.search}`, state: location.state };
  return null;
}

/** Made-up UUIDs: a queue takes ids of that shape only. */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const C1 = uuid(1);
const C2 = uuid(2);
const C3 = uuid(3);

function renderWith(state: unknown, id = C1) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: `/candidates/${id}`, search: '?tab=phone', state }]}>
      <Probe />
      <Routes>
        <Route path="/candidates/:id" element={<CandidateDetailRoute />} />
      </Routes>
    </MemoryRouter>,
  );
}

const SESSION = { ...mockSession, id: 's-under-review', status: 'completed', mode: 'live', created_at: '2026-12-10T08:00:00.000Z', review_mark: null };
const detailWith = (mark: unknown = null, carriesMarks = true, candidate: Record<string, unknown> = {}) => {
  const session = carriesMarks ? { ...SESSION, review_mark: mark } : (({ review_mark: _drop, ...rest }) => rest)(SESSION);
  return {
    ...mockCandidateDetail,
    candidate: { ...mockCandidate, id: C1, ...candidate },
    sessions: [session],
    assessments: [{ ...mockAssessment, id: 'a-1', session_id: SESSION.id }],
  };
};
/** Another made-up person, at their own id. */
const otherDetail = (id: string, name: string) => detailWith(null, true, { id, name, email: `${name.split(' ')[0]!.toLowerCase()}@example.com` });
const MARK = { reviewed_at: '2026-12-11T09:00:00.000Z', reviewed_by: 'u-admin' };
const queue = (order: string[], open: string[]) => ({ listSearch: '?status=screened', reviewQueue: { order, open } });
const nextLink = () => screen.queryByRole('link', { name: /^Next not reviewed/ });
const showing = () => document.querySelector('[data-next-not-reviewed]')?.getAttribute('data-next-not-reviewed') ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  signedIn.me = ADMIN;
  mockApi.listRoles.mockResolvedValue([]);
  mockApi.getCandidatePhoneScreenings.mockResolvedValue({ ok: true, enabled: true, cycles: [], current_cycle: null });
  mockApi.getSession.mockResolvedValue(mockSessionDetail);
  mockApi.getCandidate.mockImplementation((id: string) => Promise.resolve(id === C1 ? detailWith() : otherDetail(id, 'Ben Sample')));
});

// M045 S8: each candidate is its own page (`CandidateDetailRoute` keys it by id), so its effects run again
// on every press. None of them may ask who is asking.
afterEach(() => {
  expect(mockApi.getMe).not.toHaveBeenCalled();
});


const reviewNext = vi.hoisted(() => vi.fn());
import { resetWalkCacheForTests } from '../components/review/ServerNextNotReviewed';
vi.mock('../lib/candidate-list-server', async () => {
  const actual = await vi.importActual<typeof import('../lib/candidate-list-server')>('../lib/candidate-list-server');
  return { ...actual, fetchCandidateReviewNext: (...args: unknown[]) => reviewNext(...args) };
});

const SERVER_ME = { ...ADMIN, serverCandidateList: true as const };
const handed = (listQuery = '?status=screened') => ({ listSearch: '?status=screened', listQuery });

describe('Next not reviewed on the candidate page, server mode', () => {
  beforeEach(() => {
    resetWalkCacheForTests();
    signedIn.me = SERVER_ME;
    reviewNext.mockReset();
  });

  it('asks the server with the handed list query and links to its target, with its count', async () => {
    reviewNext.mockResolvedValue({ next_id: C3, others_not_reviewed: 4, current_open: true, search_capped: false, pending_refresh: 0 });
    renderWith(handed());
    const link = await screen.findByRole('link', { name: /^Next not reviewed/ });
    expect(link).toHaveAttribute('href', `/candidates/${C3}?tab=phone`);
    expect(link).toHaveAccessibleDescription('4 others not reviewed in this list');
    expect(reviewNext).toHaveBeenCalledTimes(1);
    expect(reviewNext.mock.calls[0]![0]).toBe('status=screened');
    expect(reviewNext.mock.calls[0]![1]).toBe(C1);
    await userEvent.click(link);
    expect(seen.path).toBe(`/candidates/${C3}?tab=phone`);
    expect(seen.state).toEqual({ listSearch: '?status=screened', listQuery: 'status=screened' });
  });

  it('asks again after a mark, and shows what the server says', async () => {
    mockApi.markPhoneReviewed.mockResolvedValue({ review_mark: MARK });
    reviewNext.mockResolvedValueOnce({ next_id: C2, others_not_reviewed: 1, current_open: true, search_capped: false, pending_refresh: 0 });
    reviewNext.mockResolvedValueOnce({ next_id: null, others_not_reviewed: 0, current_open: false, search_capped: false, pending_refresh: 0 });
    renderWith(handed());
    await screen.findByRole('link', { name: /^Next not reviewed/ });
    await waitFor(() => expect(showing()).toBe('next'));
    await userEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    await waitFor(() => expect(reviewNext).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(showing()).toBe('all'));
    expect(screen.getByText('All reviewed in this list')).toBeVisible();
  });

  it('says only this one is left when the server says this one is still to review', async () => {
    reviewNext.mockResolvedValue({ next_id: null, others_not_reviewed: 0, current_open: true, search_capped: false, pending_refresh: 0 });
    renderWith(handed());
    await waitFor(() => expect(showing()).toBe('only'));
  });

  it('says all are reviewed in this list when the server says this one is not among them', async () => {
    reviewNext.mockResolvedValue({ next_id: null, others_not_reviewed: 0, current_open: false, search_capped: false, pending_refresh: 0 });
    renderWith(handed());
    await waitFor(() => expect(showing()).toBe('all'));
  });

  it('a list query the server cannot walk (422, a rubric filter) shows no link', async () => {
    const { ServerListUnsupported } = await import('../lib/candidate-list-server');
    reviewNext.mockRejectedValue(new ServerListUnsupported());
    renderWith(handed('?rubric=m1:3'));
    await waitFor(() => expect(reviewNext).toHaveBeenCalled());
    await waitFor(() => expect(document.querySelector('[data-next-not-reviewed-pending]')).toBeNull());
    expect(nextLink()).toBeNull();
  });

  it('a history entry holding #551\'s id lists keeps the legacy walk and asks nothing', async () => {
    renderWith(queue([C1, C2], [C1, C2]));
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', `/candidates/${C2}?tab=phone`);
    expect(reviewNext).not.toHaveBeenCalled();
  });

  it('a page opened from a bare link shows no link and asks nothing', async () => {
    renderWith(null);
    await screen.findByRole('button', { name: 'Mark reviewed' });
    expect(nextLink()).toBeNull();
    expect(reviewNext).not.toHaveBeenCalled();
  });

  it('a failed answer shows no link', async () => {
    reviewNext.mockRejectedValue(new Error('x'));
    renderWith(handed());
    await screen.findByRole('button', { name: 'Mark reviewed' });
    await waitFor(() => expect(reviewNext).toHaveBeenCalled());
    await waitFor(() => expect(document.querySelector('[data-next-not-reviewed-pending]')).toBeNull());
    expect(nextLink()).toBeNull();
  });

  it('in legacy mode a handed list query is not used', async () => {
    signedIn.me = ADMIN;
    renderWith(handed());
    await screen.findByRole('button', { name: 'Mark reviewed' });
    expect(nextLink()).toBeNull();
    expect(reviewNext).not.toHaveBeenCalled();
  });

  it('the Phone tab shown again does not ask again when nothing changed', async () => {
    reviewNext.mockResolvedValue({ next_id: C3, others_not_reviewed: 4, current_open: true, search_capped: false, pending_refresh: 0 });
    renderWith(handed());
    await screen.findByRole('link', { name: /^Next not reviewed/ });
    expect(reviewNext).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('tab', { name: 'Profile' }));
    await userEvent.click(screen.getByRole('tab', { name: 'Phone screening' }));
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', `/candidates/${C3}?tab=phone`);
    expect(reviewNext).toHaveBeenCalledTimes(1);
  });

  it('a 404 from the walk shows no link and moves the tab to the legacy list', async () => {
    const server = await import('../lib/candidate-list-server');
    server.resetServerListForTests();
    reviewNext.mockImplementation(async () => {
      server.fallBackToLegacyList();
      throw new server.ServerListOff();
    });
    renderWith(handed());
    await waitFor(() => expect(reviewNext).toHaveBeenCalled());
    await waitFor(() => expect(server.serverListFellBack()).toBe(true));
    expect(nextLink()).toBeNull();
    server.resetServerListForTests();
  });

  it('a shared viewer in server mode: no walk, and no list, count, pick or summary read', async () => {
    signedIn.me = { ...SHARED_VIEWER, serverCandidateList: true as const };
    renderWith(handed());
    await waitFor(() => expect(mockApi.getCandidate).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(reviewNext).not.toHaveBeenCalled();
    expect(nextLink()).toBeNull();
  });
});
