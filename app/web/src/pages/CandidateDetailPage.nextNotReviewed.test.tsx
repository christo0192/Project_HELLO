/**
 * Candidate page: "Next not reviewed" (owner-approved sample, 2026-12-10). The Candidates list hands its
 * order and its not-reviewed rows over in router state; the link opens the next one after this candidate,
 * wrapping once to the start, and a mark made here counts at once. None from a bare link, on an API without
 * marks, or for a shared viewer.
 *
 * Every name and id here is made up.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CandidateDetailPage } from './CandidateDetailPage';
import { mockAssessment, mockCandidateDetail, mockSession, mockSessionDetail } from '../test/helpers';

const shared = vi.hoisted(() => ({ on: false }));
vi.mock('../lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/auth')>()),
  useIsSharedViewer: () => shared.on,
}));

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

function renderWith(state: unknown, id = 'candidate-1') {
  return render(
    <MemoryRouter initialEntries={[{ pathname: `/candidates/${id}`, search: '?tab=phone', state }]}>
      <Probe />
      <Routes>
        <Route path="/candidates/:id" element={<CandidateDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const SESSION = { ...mockSession, id: 's-under-review', status: 'completed', mode: 'live', created_at: '2026-12-10T08:00:00.000Z', review_mark: null };
const detailWith = (mark: unknown = null, carriesMarks = true) => {
  const session = carriesMarks ? { ...SESSION, review_mark: mark } : (({ review_mark: _drop, ...rest }) => rest)(SESSION);
  return { ...mockCandidateDetail, sessions: [session], assessments: [{ ...mockAssessment, id: 'a-1', session_id: SESSION.id }] };
};
const MARK = { reviewed_at: '2026-12-11T09:00:00.000Z', reviewed_by: 'u-admin' };
const queue = (order: string[], open: string[]) => ({ listSearch: '?status=screened', reviewQueue: { order, open } });
const nextLink = () => screen.queryByRole('link', { name: /^Next not reviewed/ });

beforeEach(() => {
  vi.clearAllMocks();
  shared.on = false;
  mockApi.listRoles.mockResolvedValue([]);
  mockApi.getMe.mockResolvedValue({ userId: 'u-admin', email: null, role: 'admin', active: true });
  mockApi.getCandidatePhoneScreenings.mockResolvedValue({ ok: true, enabled: true, cycles: [], current_cycle: null });
  mockApi.getSession.mockResolvedValue(mockSessionDetail);
  mockApi.getCandidate.mockResolvedValue(detailWith());
});

describe('Next not reviewed on the candidate page', () => {
  it("links to the next not-reviewed candidate after this one, in the list's order", async () => {
    renderWith(queue(['c-0', 'candidate-1', 'c-2', 'c-3'], ['c-0', 'candidate-1', 'c-3']));
    const link = await screen.findByRole('link', { name: /^Next not reviewed/ });
    expect(link).toHaveAttribute('href', '/candidates/c-3?tab=phone');
    expect(link).toHaveAccessibleDescription('2 others not reviewed in this list');
    // Right after the review mark, in the header line.
    const mark = screen.getByRole('button', { name: 'Mark reviewed' });
    expect(mark.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('wraps once to the start of the list', async () => {
    renderWith(queue(['c-0', 'c-2', 'candidate-1'], ['c-0', 'candidate-1']));
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', '/candidates/c-0?tab=phone');
  });

  it('a mark made here counts at once and travels on; the list address travels too', async () => {
    mockApi.markPhoneReviewed.mockResolvedValue({ review_mark: MARK });
    renderWith(queue(['candidate-1', 'c-2'], ['candidate-1', 'c-2']));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));
    await screen.findByRole('button', { name: /Undo/ });
    // Shown whether or not this one is marked: a reviewer may skip.
    await userEvent.click(screen.getByRole('link', { name: /^Next not reviewed/ }));
    expect(seen.path).toBe('/candidates/c-2?tab=phone');
    expect(seen.state).toEqual({ listSearch: '?status=screened', reviewQueue: { order: ['candidate-1', 'c-2'], open: ['c-2'] } });
  });

  it('says only this one is left while it is not marked, and all reviewed once it is, with the way back', async () => {
    mockApi.markPhoneReviewed.mockResolvedValue({ review_mark: MARK });
    renderWith(queue(['c-0', 'candidate-1'], ['candidate-1']));
    await waitFor(() => expect(document.querySelector('[data-next-not-reviewed="only"]')).not.toBeNull());
    expect(screen.getByText('All others reviewed')).toBeVisible();
    expect(nextLink()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    const done = await waitFor(() => {
      const found = document.querySelector('[data-next-not-reviewed="all"]') as HTMLElement | null;
      expect(found).not.toBeNull();
      return found!;
    });
    expect(within(done).getByText('All reviewed in this list')).toBeVisible();
    expect(within(done).getByRole('link', { name: 'Back to the list' })).toHaveAttribute('href', '/candidates?status=screened');
  });

  it('keeps one room for all three states, so nothing beside it moves', async () => {
    renderWith(queue(['candidate-1', 'c-2'], ['candidate-1', 'c-2']));
    await screen.findByRole('link', { name: /^Next not reviewed/ });
    const room = document.querySelector('[data-next-not-reviewed]') as HTMLElement;
    expect(room.className).toContain('inline-grid');
    // All three are drawn in the one cell; only one is visible, the others take room and no focus.
    const layers = Array.from(room.children) as HTMLElement[];
    expect(layers).toHaveLength(3);
    expect(layers.filter((layer) => layer.className.includes('invisible'))).toHaveLength(2);
    for (const hidden of layers.filter((layer) => layer.className.includes('invisible'))) {
      for (const link of hidden.querySelectorAll('a')) expect(link).toHaveAttribute('tabindex', '-1');
    }
  });

  it('shows no link when the page was opened from a bare link (nothing handed over)', async () => {
    renderWith(null);
    await screen.findByRole('button', { name: 'Mark reviewed' });
    expect(nextLink()).toBeNull();
    expect(document.querySelector('[data-next-not-reviewed]')).toBeNull();
  });

  it('shows no link on an API that does not answer review marks', async () => {
    mockApi.getCandidate.mockResolvedValue(detailWith(null, false));
    renderWith(queue(['candidate-1', 'c-2'], ['candidate-1', 'c-2']));
    await screen.findByRole('tab', { name: 'Phone screening' });
    expect(nextLink()).toBeNull();
  });

  it('shows no link for a shared viewer', async () => {
    shared.on = true;
    renderWith(queue(['candidate-1', 'c-2'], ['candidate-1', 'c-2']));
    await screen.findByRole('tab', { name: 'Phone screening' });
    expect(nextLink()).toBeNull();
  });

  it('ignores router state that is not a queue', async () => {
    renderWith({ listSearch: '?x=1', reviewQueue: { order: 'c-2', open: [1, 2] } });
    await screen.findByRole('button', { name: 'Mark reviewed' });
    expect(nextLink()).toBeNull();
  });
});
