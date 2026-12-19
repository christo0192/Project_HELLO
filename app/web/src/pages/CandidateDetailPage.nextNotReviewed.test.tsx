/**
 * Candidate page: "Next not reviewed" (owner-approved sample, 2026-12-10). The Candidates list hands its
 * order and its not-reviewed rows over in router state; the link opens the next one after this candidate,
 * wrapping once to the start, and a mark made here counts at once. None from a bare link, on an API without
 * marks, or for a shared viewer. A candidate the list shows as "—" (an appeal blocks decision use, or no
 * judged screening) is only ever taken out of the queue. Each candidate is its own page: a Next press never
 * leaves the one before on screen, and a late answer never lands on another.
 *
 * Every name and id here is made up.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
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
let goBack: () => void = () => undefined;
function Probe() {
  const location = useLocation();
  const navigate = useNavigate();
  seen = { path: `${location.pathname}${location.search}`, state: location.state };
  goBack = () => navigate(-1);
  return null;
}

/** Made-up UUIDs: a queue takes ids of that shape only. */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const C0 = uuid(100);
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

describe('Next not reviewed on the candidate page', () => {
  it("links to the next not-reviewed candidate after this one, in the list's order", async () => {
    renderWith(queue([C0, C1, C2, C3], [C0, C1, C3]));
    const link = await screen.findByRole('link', { name: /^Next not reviewed/ });
    expect(link).toHaveAttribute('href', `/candidates/${C3}?tab=phone`);
    expect(link).toHaveAccessibleDescription('2 others not reviewed in this list');
    // Right after the review mark, in the header line.
    const mark = screen.getByRole('button', { name: 'Mark reviewed' });
    expect(mark.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('wraps once to the start of the list', async () => {
    renderWith(queue([C0, C2, C1], [C0, C1]));
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', `/candidates/${C0}?tab=phone`);
  });

  it('a mark made here counts at once and travels on; the list address travels too', async () => {
    mockApi.markPhoneReviewed.mockResolvedValue({ review_mark: MARK });
    renderWith(queue([C1, C2], [C1, C2]));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));
    await screen.findByRole('button', { name: /Undo/ });
    // Shown whether or not this one is marked: a reviewer may skip.
    await userEvent.click(screen.getByRole('link', { name: /^Next not reviewed/ }));
    expect(seen.path).toBe(`/candidates/${C2}?tab=phone`);
    expect(seen.state).toEqual({ listSearch: '?status=screened', reviewQueue: { order: [C1, C2], open: [C2] } });
  });

  it('says only this one is left while it is not marked, and all reviewed once it is, with the way back', async () => {
    mockApi.markPhoneReviewed.mockResolvedValue({ review_mark: MARK });
    renderWith(queue([C0, C1], [C1]));
    await waitFor(() => expect(showing()).toBe('only'));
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

  it('keeps one room for all four states, so nothing beside it moves', async () => {
    renderWith(queue([C1, C2], [C1, C2]));
    await screen.findByRole('link', { name: /^Next not reviewed/ });
    const room = document.querySelector('[data-next-not-reviewed]') as HTMLElement;
    expect(room.className).toContain('inline-grid');
    // All four are drawn in the one cell; only one is visible, the others take room and no focus.
    const layers = Array.from(room.children) as HTMLElement[];
    expect(layers).toHaveLength(4);
    expect(layers.filter((layer) => layer.className.includes('invisible'))).toHaveLength(3);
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
    renderWith(queue([C1, C2], [C1, C2]));
    await screen.findByRole('tab', { name: 'Phone screening' });
    expect(nextLink()).toBeNull();
  });

  it('shows no link for a shared viewer', async () => {
    signedIn.me = SHARED_VIEWER;
    renderWith(queue([C1, C2], [C1, C2]));
    await screen.findByRole('tab', { name: 'Phone screening' });
    expect(nextLink()).toBeNull();
  });

  it('ignores router state that is not a queue', async () => {
    renderWith({ listSearch: '?x=1', reviewQueue: { order: C2, open: [1, 2] } });
    await screen.findByRole('button', { name: 'Mark reviewed' });
    expect(nextLink()).toBeNull();
  });
});

describe('a candidate the list shows as "—" is never put in the queue', () => {
  const BLOCKED = { decision_use_blocked_at: '2026-12-09T10:00:00.000Z' };

  it('an appeal blocking decision use: Next hands on a queue without this candidate', async () => {
    mockApi.getCandidate.mockImplementation((id: string) => Promise.resolve(id === C1 ? detailWith(null, true, BLOCKED) : otherDetail(id, 'Ben Sample')));
    renderWith(queue([C1, C2], [C2]));
    const link = await screen.findByRole('link', { name: /^Next not reviewed/ });
    expect(link).toHaveAccessibleDescription('1 other not reviewed in this list');
    await userEvent.click(link);
    expect(seen.state).toEqual({ listSearch: '?status=screened', reviewQueue: { order: [C1, C2], open: [C2] } });
  });

  it('an appeal blocking decision use takes it out of a queue that had it, and the words say all are reviewed', async () => {
    mockApi.getCandidate.mockResolvedValue(detailWith(null, true, BLOCKED));
    renderWith(queue([C0, C1], [C1]));
    await waitFor(() => expect(showing()).toBe('all'));
    expect(nextLink()).toBeNull();
  });

  it('no judged screening: the words say all are reviewed, not "all others"', async () => {
    mockApi.getCandidate.mockResolvedValue({ ...detailWith(), assessments: [] });
    renderWith(queue([C0, C1], []));
    await waitFor(() => expect(showing()).toBe('all'));
  });

  it('no judged screening, with a queue that had it: Next hands on a queue without it', async () => {
    mockApi.getCandidate.mockImplementation((id: string) => Promise.resolve(id === C1 ? { ...detailWith(), assessments: [] } : otherDetail(id, 'Ben Sample')));
    renderWith(queue([C1, C2], [C1, C2]));
    await userEvent.click(await screen.findByRole('link', { name: /^Next not reviewed/ }));
    expect(seen.state).toEqual({ listSearch: '?status=screened', reviewQueue: { order: [C1, C2], open: [C2] } });
  });
});

describe('a crafted id never reaches an address', () => {
  it.each(['../settings', 'x?tab=profile'])('a handed queue holding %s is no queue and gives no link', async (crafted) => {
    renderWith(queue([C1, crafted], [C1, crafted]));
    await screen.findByRole('button', { name: 'Mark reviewed' });
    expect(nextLink()).toBeNull();
    expect(document.querySelector('[data-next-not-reviewed]')).toBeNull();
    for (const link of screen.queryAllByRole('link')) expect(link.getAttribute('href') ?? '').not.toContain(crafted.slice(0, 4));
  });
});

describe('a Next press opens the next candidate on a page of its own', () => {
  const pending = () => {
    let settle: { resolve: (value: unknown) => void; reject: (error: unknown) => void } = { resolve: () => undefined, reject: () => undefined };
    const promise = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    return { promise, ...settle };
  };

  async function pressNext(next: { promise: Promise<unknown> }, first: Promise<unknown> = Promise.resolve(detailWith())) {
    mockApi.getCandidate.mockImplementation((id: string) => (id === C1 ? first : next.promise));
    renderWith(queue([C1, C2], [C1, C2]));
    await userEvent.click(await screen.findByRole('link', { name: /^Next not reviewed/ }));
    expect(seen.path).toBe(`/candidates/${C2}?tab=phone`);
  }

  it('M045 S8: a press reads the next candidate and nothing about who is asking', async () => {
    renderWith(queue([C1, C2, C3], [C1, C2, C3]));
    await userEvent.click(await screen.findByRole('link', { name: /^Next not reviewed/ }));
    expect(seen.path).toBe(`/candidates/${C2}?tab=phone`);
    expect((await screen.findAllByText('Ben Sample')).length).toBeGreaterThan(0);
    // The new page offers the admin's controls at once, from the answer the sign-in check holds.
    expect(await screen.findByRole('button', { name: 'Mark reviewed' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('link', { name: /^Next not reviewed/ }));
    expect(seen.path).toBe(`/candidates/${C3}?tab=phone`);
    await screen.findByRole('button', { name: 'Mark reviewed' });
    expect(mockApi.getCandidate.mock.calls.map(([id]) => id)).toEqual([C1, C2, C3]);
    expect(mockApi.getMe).not.toHaveBeenCalled();
  });

  it('shows the next candidate loading while its read is out, with nothing of the one before', async () => {
    const next = pending();
    await pressNext(next);
    expect(screen.getByText('Loading candidate…')).toBeInTheDocument();
    expect(screen.queryAllByText('Jane Doe')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).toBeNull();
    await act(async () => next.resolve(otherDetail(C2, 'Ben Sample')));
    expect((await screen.findAllByText('Ben Sample')).length).toBeGreaterThan(0);
    expect(screen.queryAllByText('Jane Doe')).toHaveLength(0);
  });

  it('shows an error, not the one before, when the next candidate cannot be read', async () => {
    const next = pending();
    await pressNext(next);
    await act(async () => next.reject(Object.assign(new Error('Candidate read failed'), { status: 500 })));
    expect(await screen.findByText(/Candidate read failed/)).toBeInTheDocument();
    expect(screen.queryAllByText('Jane Doe')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).toBeNull();
  });

  it("a late answer for the next candidate never lands on the one before, after Back", async () => {
    const next = pending();
    await pressNext(next);
    // Back to the first one before the second one's read is in.
    await act(async () => goBack());
    expect(seen.path).toBe(`/candidates/${C1}?tab=phone`);
    expect((await screen.findAllByText('Jane Doe')).length).toBeGreaterThan(0);
    // Now the second one's read comes in, late.
    await act(async () => next.resolve(otherDetail(C2, 'Ben Sample')));
    expect(screen.queryAllByText('Ben Sample')).toHaveLength(0);
    expect(screen.getAllByText('Jane Doe').length).toBeGreaterThan(0);
    expect(seen.path).toBe(`/candidates/${C1}?tab=phone`);
  });
});
