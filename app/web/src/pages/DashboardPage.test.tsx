/**
 * DashboardPage — truthful, fully-navigable recruiter business dashboard:
 *   - KPIs derived from candidate statuses, each a drill-down link
 *   - screening funnel donut with per-status legend links + click-to-navigate
 *   - completion + outcome links, all → /candidates?status=…
 *   - candidate intake trend (all roles) from created_at
 *   - prioritized work queue from notification intents (interviewer/admin)
 *   - viewer/empty/error/retry, axe, reduced-motion + dark render
 *
 * Charts run under jsdom with the same stubs as the chart-lib suite.
 */
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useSearchParams } from 'react-router-dom';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { DashboardPage } from './DashboardPage';
import { candidatesHref } from '../components/talent';
import { ApiError } from '../lib/api-client';
import { API_ERROR_COPY } from '../lib/api-error-copy';
import { signedIn } from '../test/signed-in';
import {
  stubMatchMedia,
  stubResizeObserver,
  stubCanvasContext,
  allowEchartsInitWarnings,
} from '../components/design/__tests__/helpers';

const {
  getMe, listCandidates, listNotificationIntents, getCandidatesSummary, getPhoneCalendar,
  getScreeningFunnel, listRoles,
} = vi.hoisted(() => ({
  getMe: vi.fn(),
  listCandidates: vi.fn(),
  listNotificationIntents: vi.fn(),
  getCandidatesSummary: vi.fn(),
  getPhoneCalendar: vi.fn(),
  getScreeningFunnel: vi.fn(),
  listRoles: vi.fn(),
}));

/** Zeroed funnel payload: the scoreboard renders, nothing competes with the
 *  page-level queries below, and no test here asserts on its numbers. */
const EMPTY_FUNNEL = {
  range: { from: '2026-08-18', to: '2026-09-16' },
  totals: {
    entered_parse: 0, parsed_ok: 0, needs_review: 0, parse_failed: 0,
    dialed: 0, connected: 0, consent_passed: 0, consent_dropped: 0, answered_ge1: 0,
    scored: 0, qualified: 0, on_hold: 0, disqualified: 0, human_review: 0,
    reached_reference_check: 0, attempts_total: 0, connects_total: 0,
    total_call_seconds: 0, hr_qualified: 0, hr_disqualified: 0, hr_awaiting: 0,
    hr_unknown: 0, candidates_total: 0,
  },
  conversions: {
    parse_to_dial: null, dial_to_connect: null, connect_to_consent: null,
    consent_to_answered: null, answered_to_scored: null, scored_to_qualified: null,
    qualified_to_reference_check: null, hr_advance_rate: null,
  },
  series: [],
  refreshed_at: null,
  // A CONFIGURED, computed tenant. The previous fixture set
  // `hr_tracking_configured: false` and `rollup_refreshed_at: null`, which put
  // the shared dashboard permanently into a degraded state for every test in
  // this file — and meant the axe run below never saw the HR band's three
  // cards or its footnote, i.e. the newest markup was the markup a11y never
  // checked.
  meta: {
    hr_tracking_configured: true,
    schema_current: true,
    rollup_refreshed_at: '2026-09-16T06:00:00Z',
    rollup_freshness_known: true,
    refresh_window_days: 30,
  },
};

// M045 S8: who is asking comes from the sign-in check, never a read of the page's own.
vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);

vi.mock('../api', () => ({
  api: {
    // Kept so a call would be seen: the page must never make it (see `afterEach`).
    getMe: (...args: any[]) => getMe(...args),
    // The screening scoreboard loads these on mount. Unmocked they reject,
    // which renders a SECOND "Try again" button and makes the page-level
    // button queries below ambiguous.
    getScreeningFunnel: (...args: any[]) => getScreeningFunnel(...args),
    listRoles: (...args: any[]) => listRoles(...args),
    listCandidates: (...args: any[]) => listCandidates(...args),
    listNotificationIntents: (...args: any[]) => listNotificationIntents(...args),
    getCandidatesSummary: (...args: any[]) => getCandidatesSummary(...args),
    getPhoneCalendar: (...args: any[]) => getPhoneCalendar(...args),
  },
  ApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) {
      super(m);
      this.status = s;
    }
  },
}));

const ADMIN_ME = { userId: 'u-admin', email: 'admin@example.com', role: 'admin' as const, active: true };
const VIEWER_ME = { userId: 'u-viewer', email: 'viewer@example.com', role: 'viewer' as const, active: true };
const INTERVIEWER_ME = { userId: 'u-int', email: 'int@example.com', role: 'interviewer' as const, active: true };

const CANDIDATES = [
  { id: 'c1', name: 'Jane Doe', email: 'jane@example.com', phone_e164: '+1', phone_valid: true, skills: ['React'], experience_years: 5, status: 'new', role_id: null, created_at: '2026-06-01T00:00:00Z' },
  { id: 'c2', name: 'Bob Smith', email: 'bob@example.com', phone_e164: null, phone_valid: false, skills: [], experience_years: null, status: 'screened', role_id: null, created_at: '2026-06-02T00:00:00Z' },
  { id: 'c3', name: 'Alice Wu', email: 'alice@example.com', phone_e164: '+2', phone_valid: true, skills: ['Python'], experience_years: 3, status: 'screening', role_id: null, created_at: '2026-06-03T00:00:00Z' },
  { id: 'c4', name: 'Ken Ito', email: 'ken@example.com', phone_e164: '+3', phone_valid: true, skills: [], experience_years: 2, status: 'advanced', role_id: null, created_at: '2026-06-04T00:00:00Z' },
];

const INTENTS = [
  { id: 'i1', kind: 'assessment_ready', candidate_id: 'c1', consent_verified: true, created_at: '2026-06-04T00:00:00Z' },
  { id: 'i2', kind: 'appeal_resolved', candidate_id: 'c2', consent_verified: false, created_at: '2026-06-04T01:00:00Z' },
  { id: 'i3', kind: 'quota_warning', candidate_id: null, consent_verified: false, created_at: '2026-06-04T02:00:00Z' },
];

const SUMMARY = {
  assessed_count: 3,
  average_score: 64,
  recommendation_distribution: { advance: 2, hold: 0, reject: 1 },
};

const PHONE_CALENDAR = {
  ok: true,
  enabled: true,
  range: { from: '2026-06-04T18:30:00.000Z', to: '2026-06-11T18:30:00.000Z' },
  window: { time_zone: 'Asia/Kolkata', open_ist: '09:00:00', close_ist: '21:00:00', temporary_247_until_ist: '2026-09-06' },
  count: 0,
  truncated: false,
  appointments: [],
};

function CandidatesProbe() {
  const [params] = useSearchParams();
  return (
    <div data-testid="probe">
      status={params.get('status') ?? ''};recommendation={params.get('recommendation') ?? ''};
      assessed={params.get('assessed') ?? ''}
    </div>
  );
}

function wrap(ui: ReactNode) {
  return (
    <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route path="/dashboard" element={ui} />
          <Route path="/candidates" element={<CandidatesProbe />} />
        </Routes>
    </MemoryRouter>
  );
}

function renderDashboard() {
  return render(wrap(<DashboardPage />));
}

/**
 * M045 S14: the page reads through the data cache, which tells its watchers on a timer by default; here
 * on a microtask, when the page's own promise used to land, so every assertion below waits exactly as it
 * did before the cache.
 */
beforeAll(() => notifyManager.setScheduler((callback) => queueMicrotask(callback)));
afterAll(() => notifyManager.setScheduler(defaultScheduler));

describe('DashboardPage', () => {
  beforeEach(() => {
    stubResizeObserver();
    stubCanvasContext();
    stubMatchMedia(true, '(prefers-reduced-motion: reduce)');
    allowEchartsInitWarnings();
    vi.clearAllMocks();
    signedIn.me = ADMIN_ME;
    getMe.mockResolvedValue(ADMIN_ME);
    listCandidates.mockResolvedValue(CANDIDATES);
    listNotificationIntents.mockResolvedValue({ intents: [] });
    getCandidatesSummary.mockResolvedValue(SUMMARY);
    getPhoneCalendar.mockResolvedValue(PHONE_CALENDAR);
    getScreeningFunnel.mockResolvedValue(EMPTY_FUNNEL);
    listRoles.mockResolvedValue([]);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    // M045 S8: the page never asks who is asking; the sign-in check already knows.
    expect(getMe).not.toHaveBeenCalled();
  });

  it('loads the phone schedule only for recruiter roles', async () => {
    renderDashboard();
    await screen.findByRole('heading', { name: 'Phone schedule' });
    expect(getPhoneCalendar).toHaveBeenCalledTimes(1);

    getPhoneCalendar.mockClear();
    signedIn.me = VIEWER_ME;
    renderDashboard();
    await screen.findByRole('link', { name: 'Candidates: 4' });
    expect(getPhoneCalendar).not.toHaveBeenCalled();
  });

  describe('M045 S8: every read starts at mount, and each panel draws as its answer arrives', () => {
    const never = () => new Promise(() => {});

    it('starts every read at once, before any answers, and draws the page around them', () => {
      for (const read of [listCandidates, getCandidatesSummary, listNotificationIntents, getPhoneCalendar, getScreeningFunnel]) {
        read.mockReturnValue(never());
      }
      renderDashboard();
      // Nothing has answered, and every read is already out: none waited for another.
      for (const read of [listCandidates, getCandidatesSummary, listNotificationIntents, getPhoneCalendar, getScreeningFunnel]) {
        expect(read).toHaveBeenCalledTimes(1);
      }
      // No page-wide spinner in front of it: the header and every panel, each in its own loading state.
      expect(screen.queryByText('Loading dashboard…')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Mission Control' })).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Assessments' })).toHaveTextContent('Loading assessments…');
      expect(screen.getByRole('region', { name: 'Action queue' })).toHaveTextContent('Loading action items…');
      expect(screen.getByRole('region', { name: 'Phone schedule' })).toHaveTextContent('Loading schedule…');
      expect(screen.getByRole('region', { name: 'Recent candidates' })).toHaveTextContent('Loading candidates…');
    });

    it('draws a fast panel while a slow read is still out', async () => {
      listCandidates.mockReturnValue(never());
      listNotificationIntents.mockReturnValue(never());
      getPhoneCalendar.mockReturnValue(never());
      renderDashboard();
      const assessments = screen.getByRole('region', { name: 'Assessments' });
      expect(await within(assessments).findByRole('link', { name: /average assessment score 64/i })).toBeInTheDocument();
      // The slow ones still say they are loading, beside it.
      expect(screen.getByRole('region', { name: 'Action queue' })).toHaveTextContent('Loading action items…');
      expect(screen.getByRole('region', { name: 'Phone schedule' })).toHaveTextContent('Loading schedule…');
      expect(within(pipeline()).getAllByText('Loading')).toHaveLength(4);
    });

    const pipeline = () => screen.getByRole('group', { name: 'Pipeline' });

    it.each([
      ['admin', ADMIN_ME, { missionControl: true, work: true }],
      ['interviewer', INTERVIEWER_ME, { missionControl: false, work: true }],
      ['viewer', VIEWER_ME, { missionControl: false, work: false }],
    ] as const)('draws the %s panels from the first paint, no others', async (_name, me, expected) => {
      signedIn.me = me;
      renderDashboard();
      // First paint, before any answer: the role-dependent panels are already decided.
      expect(screen.queryByRole('link', { name: 'Mission Control' }) !== null).toBe(expected.missionControl);
      expect(screen.queryByRole('region', { name: 'Phone schedule' }) !== null).toBe(expected.work);
      expect(screen.queryByText(/Action items require interviewer or admin access/) === null).toBe(expected.work);
      await screen.findByRole('link', { name: 'Candidates: 4' });
      expect(screen.queryByRole('heading', { name: 'Screening performance' }) !== null).toBe(expected.work);
      expect(listNotificationIntents).toHaveBeenCalledTimes(expected.work ? 1 : 0);
      expect(getPhoneCalendar).toHaveBeenCalledTimes(expected.work ? 1 : 0);
      expect(getScreeningFunnel).toHaveBeenCalledTimes(expected.work ? 1 : 0);
      expect(listCandidates).toHaveBeenCalledTimes(1);
      expect(getCandidatesSummary).toHaveBeenCalledTimes(1);
    });

    it('Refresh reads every panel again at once, without a page-wide spinner', async () => {
      renderDashboard();
      await screen.findByRole('link', { name: 'Candidates: 4' });
      listCandidates.mockReturnValue(never());
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expect(screen.queryByText('Loading dashboard…')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeInTheDocument();
      for (const read of [listCandidates, getCandidatesSummary, listNotificationIntents, getPhoneCalendar]) {
        expect(read).toHaveBeenCalledTimes(2);
      }
    });

    it('outside the sign-in check (no role known) draws no role-gated panel and makes no role-gated read', () => {
      signedIn.me = null;
      renderDashboard();
      expect(screen.getByText('Loading dashboard…')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Mission Control' })).not.toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Phone schedule' })).not.toBeInTheDocument();
      expect(listNotificationIntents).not.toHaveBeenCalled();
      expect(getPhoneCalendar).not.toHaveBeenCalled();
      expect(getScreeningFunnel).not.toHaveBeenCalled();
    });
  });

  describe('a read that fails stays in its own panels', () => {
    const LIST_503 = new ApiError('service_unavailable', 503, 'service_unavailable');
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const SCHEDULED = {
      ...PHONE_CALENDAR,
      count: 1,
      appointments: [
        { id: 'a1', engagement_id: 'e1', starts_at: soon, ends_at: soon, ist_date: '2026-06-05', ist_start: null, ist_end: null, status: 'scheduled', source: 'recruiter', confirmed_at: null, cancel_reason: null, version: 1, created_at: soon, updated_at: soon, engagement_state: null, role_id: null, candidate: { id: 'c1', name: 'Jane Doe' } },
      ],
    };
    const region = (name: string) => screen.getByRole('region', { name });
    const pipeline = () => screen.getByRole('group', { name: 'Pipeline' });

    beforeEach(() => {
      listNotificationIntents.mockResolvedValue({ intents: INTENTS });
      getPhoneCalendar.mockResolvedValue(SCHEDULED);
    });

    /** Everything fed by something other than the list, with its data on screen. */
    async function expectTheOtherPanelsKeepTheirData() {
      expect(
        await within(region('Assessments')).findByRole('link', { name: /average assessment score 64/i }),
      ).toBeInTheDocument();
      expect(await within(region('Action queue')).findByText('Screening ready for review')).toBeInTheDocument();
      expect(
        await within(region('Phone schedule')).findByRole('list', { name: 'Next phone appointments' }),
      ).toHaveTextContent('Jane Doe');
      expect(screen.getByRole('heading', { name: 'Screening performance' })).toBeInTheDocument();
    }

    it('a list 503 leaves the other panels with their data, in plain words', async () => {
      listCandidates.mockRejectedValue(LIST_503);
      renderDashboard();

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('The candidate list did not load.');
      expect(alert).toHaveTextContent(API_ERROR_COPY.service_unavailable);
      expect(document.body).not.toHaveTextContent('service_unavailable');

      expect(screen.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeInTheDocument();
      await expectTheOtherPanelsKeepTheirData();
      expect(getScreeningFunnel).toHaveBeenCalledTimes(1);
    });

    it('says the figures are unknown, never zero and never empty', async () => {
      listCandidates.mockRejectedValue(LIST_503);
      renderDashboard();
      await screen.findByRole('alert');

      expect(within(pipeline()).getAllByText('Not available')).toHaveLength(4);
      expect(within(pipeline()).getAllByText('Could not load')).toHaveLength(4);
      // Not drill-downs into a number nobody read, and not "Candidates: 0".
      expect(within(pipeline()).queryByRole('link')).not.toBeInTheDocument();
      expect(screen.queryByText('No candidates yet')).not.toBeInTheDocument();
      expect(screen.queryByText(/of \d+ decided/)).not.toBeInTheDocument();
      expect(screen.queryByText(/% complete/)).not.toBeInTheDocument();
    });

    it('marks each panel that needs the list, and announces the failure once', async () => {
      listCandidates.mockRejectedValue(LIST_503);
      renderDashboard();
      await screen.findByRole('alert');

      for (const name of ['Pipeline by stage', 'Candidates added', 'Recent candidates']) {
        const panel = region(name);
        expect(within(panel).getByText(/candidate list did not load/i)).toBeInTheDocument();
        expect(within(panel).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
      }
      expect(screen.getAllByRole('alert')).toHaveLength(1);
    });

    it.each(['Pipeline', 'Pipeline by stage', 'Candidates added', 'Recent candidates'])(
      'Retry in %s reloads only the list',
      async (name) => {
        listCandidates.mockRejectedValueOnce(LIST_503);
        renderDashboard();
        await screen.findByRole('alert');
        await expectTheOtherPanelsKeepTheirData();

        const panel = name === 'Pipeline' ? pipeline() : region(name);
        listCandidates.mockResolvedValue(CANDIDATES);
        fireEvent.click(within(panel).getByRole('button', { name: 'Try again' }));

        expect(await screen.findByRole('link', { name: 'Candidates: 4' })).toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByRole('table', { name: 'Pipeline by stage data' })).toBeInTheDocument();
        expect(listCandidates).toHaveBeenCalledTimes(2);
        for (const other of [getCandidatesSummary, listNotificationIntents, getPhoneCalendar, getScreeningFunnel]) {
          expect(other).toHaveBeenCalledTimes(1);
        }
        await expectTheOtherPanelsKeepTheirData();
      },
    );

    it('keeps the other panels on screen while the list retries', async () => {
      listCandidates.mockRejectedValueOnce(LIST_503);
      renderDashboard();
      await screen.findByRole('alert');
      await expectTheOtherPanelsKeepTheirData();

      listCandidates.mockReturnValue(new Promise(() => {}));
      fireEvent.click(within(pipeline()).getByRole('button', { name: 'Try again' }));

      expect(screen.queryByText('Loading dashboard…')).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await expectTheOtherPanelsKeepTheirData();
      expect(within(pipeline()).getAllByText('Loading')).toHaveLength(4);
    });

    it('shows the other panels as soon as they load, before a slow list answers', async () => {
      listCandidates.mockReturnValue(new Promise(() => {}));
      renderDashboard();

      await screen.findByRole('heading', { name: 'Dashboard', level: 1 });
      await expectTheOtherPanelsKeepTheirData();
      expect(screen.queryByText('Loading dashboard…')).not.toBeInTheDocument();
      expect(within(pipeline()).getAllByText('Loading')).toHaveLength(4);
      expect(screen.queryByText('No candidates yet')).not.toBeInTheDocument();
    });

    it('does not call a queued candidate "no longer available" when only the list failed', async () => {
      listCandidates.mockRejectedValue(LIST_503);
      renderDashboard();
      await screen.findByRole('alert');
      const queue = region('Action queue');
      expect(await within(queue).findByText('Screening ready for review')).toBeInTheDocument();
      expect(within(queue).queryByText('Candidate no longer available')).not.toBeInTheDocument();
      // The row still goes where it went, and says why it has no name.
      const links = within(queue).getAllByRole('link', { name: 'Open candidate (name not loaded)' });
      expect(links.map((a) => a.getAttribute('href'))).toEqual(['/candidates/c1', '/candidates/c2']);
      expect(within(queue).getByText('Workspace-wide')).toBeInTheDocument();
      expect(within(queue).queryByText('Loading name')).not.toBeInTheDocument();
    });

    it('holds a queued name open while the list loads, then fills it in', async () => {
      let land: (rows: typeof CANDIDATES) => void = () => {};
      listCandidates.mockReturnValue(new Promise((resolve) => { land = resolve; }));
      renderDashboard();
      await screen.findByRole('heading', { name: 'Dashboard', level: 1 });
      const queue = region('Action queue');
      expect(await within(queue).findByText('Screening ready for review')).toBeInTheDocument();

      // On every load, so not five identical links nobody can tell apart, and
      // no link to a candidate who may turn out to be gone.
      expect(within(queue).getAllByText('Loading name')).toHaveLength(2);
      expect(within(queue).queryByRole('link')).not.toBeInTheDocument();
      expect(within(queue).getByText('Workspace-wide')).toBeInTheDocument();

      land(CANDIDATES);

      expect(await within(queue).findByRole('link', { name: 'Jane Doe' })).toHaveAttribute('href', '/candidates/c1');
      expect(within(queue).queryByText('Loading name')).not.toBeInTheDocument();
    });

    it('settles a queued name as "no longer available" once the list lands without them', async () => {
      let land: (rows: typeof CANDIDATES) => void = () => {};
      listCandidates.mockReturnValue(new Promise((resolve) => { land = resolve; }));
      renderDashboard();
      await screen.findByRole('heading', { name: 'Dashboard', level: 1 });
      const queue = region('Action queue');
      await within(queue).findAllByText('Loading name');

      land(CANDIDATES.slice(1));

      expect(await within(queue).findByText('Candidate no longer available')).toBeInTheDocument();
      expect(within(queue).getByRole('link', { name: 'Bob Smith' })).toBeInTheDocument();
    });

    it('still says "no longer available" when the list loaded without them', async () => {
      listCandidates.mockResolvedValue(CANDIDATES.slice(1));
      renderDashboard();
      await screen.findByRole('heading', { name: 'Dashboard', level: 1 });
      const queue = region('Action queue');
      expect(await within(queue).findByText('Candidate no longer available')).toBeInTheDocument();
      expect(within(queue).queryByRole('link', { name: /^Open candidate/ })).not.toBeInTheDocument();
    });

    it('a summary failure stays in the Assessments panel, whose Retry reloads only the summary', async () => {
      getCandidatesSummary.mockRejectedValueOnce(LIST_503);
      renderDashboard();

      const panel = await screen.findByRole('region', { name: 'Assessments' });
      const alert = await within(panel).findByRole('alert');
      expect(alert).toHaveTextContent(API_ERROR_COPY.service_unavailable);
      expect(document.body).not.toHaveTextContent('service_unavailable');
      // Everything else is fine, and is not told otherwise.
      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(await screen.findByRole('link', { name: 'Candidates: 4' })).toBeInTheDocument();
      expect(await within(region('Action queue')).findByText('Screening ready for review')).toBeInTheDocument();

      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      expect(await within(panel).findByRole('link', { name: /average assessment score 64/i })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(getCandidatesSummary).toHaveBeenCalledTimes(2);
      for (const other of [listCandidates, listNotificationIntents, getPhoneCalendar, getScreeningFunnel]) {
        expect(other).toHaveBeenCalledTimes(1);
      }
      // It never went back to the page-level spinner on the way.
      expect(screen.getByRole('link', { name: 'Candidates: 4' })).toBeInTheDocument();
    });

    it('a notifications failure stays in the queue, whose Retry reloads only the queue', async () => {
      listNotificationIntents.mockRejectedValueOnce(new ApiError('Internal server error', 500, 'internal_error'));
      renderDashboard();

      const panel = await screen.findByRole('region', { name: 'Action queue' });
      const alert = await within(panel).findByRole('alert');
      expect(alert).toHaveTextContent(API_ERROR_COPY.internal_error);
      expect(document.body).not.toHaveTextContent('Internal server error');

      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      expect(await within(panel).findByText('Screening ready for review')).toBeInTheDocument();
      expect(listNotificationIntents).toHaveBeenCalledTimes(2);
      for (const other of [listCandidates, getCandidatesSummary, getPhoneCalendar]) {
        expect(other).toHaveBeenCalledTimes(1);
      }
    });

    it('a phone schedule failure stays in its panel, whose Retry reloads only the schedule', async () => {
      getPhoneCalendar.mockRejectedValueOnce(new ApiError('phone_read_error', 500, 'phone_read_error'));
      renderDashboard();

      const panel = await screen.findByRole('region', { name: 'Phone schedule' });
      const alert = await within(panel).findByRole('alert');
      expect(alert).toHaveTextContent(API_ERROR_COPY.phone_read_error);
      expect(document.body).not.toHaveTextContent('phone_read_error');
      expect(await screen.findByRole('link', { name: 'Candidates: 4' })).toBeInTheDocument();

      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      expect(await within(panel).findByRole('list', { name: 'Next phone appointments' })).toHaveTextContent('Jane Doe');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(getPhoneCalendar).toHaveBeenCalledTimes(2);
      for (const other of [listCandidates, getCandidatesSummary, listNotificationIntents, getScreeningFunnel]) {
        expect(other).toHaveBeenCalledTimes(1);
      }
      // It never left the page for the loading panel on the way.
      expect(screen.getByRole('link', { name: 'Candidates: 4' })).toBeInTheDocument();
    });

    describe('Try again leaves focus on its panel, not the body', () => {
      const failList = () => listCandidates.mockRejectedValueOnce(LIST_503);
      it.each<[string, () => void]>([
        ['Pipeline', failList],
        ['Pipeline by stage', failList],
        ['Candidates added', failList],
        ['Recent candidates', failList],
        ['Assessments', () => getCandidatesSummary.mockRejectedValueOnce(LIST_503)],
        ['Action queue', () => listNotificationIntents.mockRejectedValueOnce(LIST_503)],
        ['Phone schedule', () => getPhoneCalendar.mockRejectedValueOnce(LIST_503)],
        ['Screening performance', () => getScreeningFunnel.mockRejectedValueOnce(LIST_503)],
      ])('%s', async (name, fail) => {
        fail();
        renderDashboard();
        await screen.findByRole('heading', { name: 'Dashboard', level: 1 });
        const panel = name === 'Pipeline' ? pipeline() : region(name);

        fireEvent.click(await within(panel).findByRole('button', { name: 'Try again' }));

        // At once, while the read is out: the pressed button is already gone.
        expect(within(panel).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
        expect(panel).toHaveFocus();
        // And still there when it lands.
        await waitFor(() => expect(screen.getByRole('link', { name: 'Candidates: 4' })).toBeInTheDocument());
        await expectTheOtherPanelsKeepTheirData();
        expect(panel).toHaveFocus();
      });
    });

    // M045 S8: a failed /api/me no longer reaches this page. The sign-in check answers it before any
    // page renders: `ProtectedRoute` shows "We couldn't check your access." with a Retry (or sends a
    // denial to /unauthorized), and nothing of this page is drawn. ProtectedRoute.test.tsx covers it.

    it('never lets a slow, stale list failure overwrite a newer answer', async () => {
      let rejectFirst: (reason: unknown) => void = () => {};
      listCandidates.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectFirst = reject; }));
      listCandidates.mockResolvedValue(CANDIDATES);
      renderDashboard();
      await screen.findByRole('heading', { name: 'Dashboard', level: 1 });

      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expect(await screen.findByRole('link', { name: 'Candidates: 4' })).toBeInTheDocument();

      rejectFirst(LIST_503);
      // Let the rejected promise's handlers run, then look again.
      await waitFor(() => expect(listCandidates).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Candidates: 4' })).toBeInTheDocument();
    });

    it('never lets a slow, stale list success overwrite a newer failure', async () => {
      let resolveFirst: (candidates: typeof CANDIDATES) => void = () => {};
      listCandidates.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
      listCandidates.mockRejectedValueOnce(LIST_503);
      renderDashboard();
      await screen.findByRole('heading', { name: 'Dashboard', level: 1 });

      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await within(await screen.findByRole('group', { name: 'Pipeline' })).findByRole('alert');

      // Inside `act`, so a bad landing would render before the assertions below.
      await act(async () => {
        resolveFirst(CANDIDATES);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(within(pipeline()).getByRole('alert')).toHaveTextContent('The candidate list did not load.');
      expect(within(pipeline()).getAllByText('Not available')).toHaveLength(4);
      expect(within(pipeline()).queryByRole('link')).not.toBeInTheDocument();
    });

    it('has no axe violations with the list failed', async () => {
      listCandidates.mockRejectedValue(LIST_503);
      const { container } = renderDashboard();
      await screen.findByRole('alert');
      await expectTheOtherPanelsKeepTheirData();
      await expect(container).toHaveNoViolations();
    });
  });

  it('renders KPI drill-down links for every stage (any role)', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();

    const total = await screen.findByRole('link', { name: 'Candidates: 4' });
    expect(total).toHaveAttribute('href', candidatesHref());

    expect(
      screen.getByRole('link', { name: /awaiting screening/i }),
    ).toHaveAttribute('href', candidatesHref({ statuses: ['new'] }));
    expect(screen.getByRole('link', { name: /in screening/i })).toHaveAttribute(
      'href',
      candidatesHref({ statuses: ['queued', 'screening'] }),
    );
    expect(
      screen.getByRole('link', { name: /^Awaiting decision:/ }),
    ).toHaveAttribute('href', candidatesHref({ statuses: ['screened'] }));
  });

  it('derives the stage bars (a captioned table) from candidate statuses', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    const table = await screen.findByRole('table', { name: 'Pipeline by stage data' });
    // Pipeline order, not size order, with the count and share on each row.
    expect(within(table).getAllByRole('rowheader').map((h) => h.textContent)).toEqual([
      'New',
      'Screening',
      'Screened',
      'Advanced',
    ]);
    expect(within(table).getAllByRole('row')[1]).toHaveTextContent('New125%');
  });

  it('drills down when a KPI link is clicked (URL filter applied)', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    const link = await screen.findByRole('link', { name: /^Awaiting decision:/ });
    fireEvent.click(link);
    expect(await screen.findByTestId('probe')).toHaveTextContent('status=screened');
  });

  it('exposes the funnel legend stages as navigable links', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    const legendLink = await screen.findByRole('link', {
      name: /New:.*View these candidates/i,
    });
    expect(legendLink).toHaveAttribute('href', candidatesHref({ statuses: ['new'] }));
  });

  it('shows completion and the outcome drill-down links', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    // 1 decided (advanced) of 4 considered = 25%
    expect(await screen.findByText(/1 of 4 decided/i)).toBeInTheDocument();
    expect(screen.getByText('25% complete')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: /^Advanced: 1 \(25%\)\. View these candidates/ }),
    ).toHaveAttribute('href', candidatesHref({ statuses: ['advanced'] }));
    // A stage with nobody in it is not drawn as an empty bar with a link to
    // an empty list; it is simply absent.
    expect(screen.queryByRole('link', { name: /^Rejected:/ })).not.toBeInTheDocument();
  });

  describe('phone outcomes (display status)', () => {
    // Dialled candidates stay `queued` in the database; the list endpoint adds
    // dial_count + the latest cycle's phone_state.
    const PHONE_CANDIDATES = [
      { ...CANDIDATES[0], id: 'p1', name: 'Dialled Dee', status: 'queued', dial_count: 3, phone_state: 'awaiting_retry' },
      { ...CANDIDATES[0], id: 'p2', name: 'Abandoned Abe', status: 'queued', dial_count: 5, phone_state: 'abandoned_no_answer', phone_state_reason: 'no_answer_budget_exhausted' },
      { ...CANDIDATES[0], id: 'p3', name: 'Failed Fay', status: 'queued', dial_count: 2, phone_state: 'failed' },
      { ...CANDIDATES[0], id: 'p4', name: 'Opted Otto', status: 'queued', dial_count: 1, phone_state: 'opted_out' },
      ...CANDIDATES,
    ];

    it('counts only live screening as "In screening" and badges the recent list', async () => {
      signedIn.me = VIEWER_ME;
      listCandidates.mockResolvedValue(PHONE_CANDIDATES);
      renderDashboard();
      const hero = await screen.findByRole('group', { name: 'Pipeline' });
      // screening (Alice) + queued-and-still-dialling (Dee). Not Abe, Fay, Otto.
      expect(within(hero).getByRole('link', { name: 'In screening: 2' })).toBeInTheDocument();
      const recent = screen.getByRole('list', { name: 'Recent candidates, newest first' });
      expect(within(recent).getByText('Queued (dialed 3)')).toBeInTheDocument();
      expect(within(recent).getByText('Abandoned: no answer')).toBeInTheDocument();
      expect(within(recent).getByText('Phone screen failed')).toBeInTheDocument();
    });

    it('says so when phone progress is unknown for some candidates, and not otherwise', async () => {
      signedIn.me = VIEWER_ME;
      listCandidates.mockResolvedValue([
        ...PHONE_CANDIDATES,
        { ...CANDIDATES[0], id: 'p9', name: 'Unknown Uma', status: 'queued', dial_count: null, phone_state: null },
      ]);
      const { unmount } = renderDashboard();
      expect(await screen.findByText(/Phone progress could not be loaded for some candidates/)).toBeInTheDocument();
      unmount();

      listCandidates.mockResolvedValue(PHONE_CANDIDATES);
      renderDashboard();
      await screen.findByRole('group', { name: 'Pipeline' });
      expect(screen.queryByText(/Phone progress could not be loaded/)).toBeNull();
    });

    it('draws "Abandoned: no answer" as its own drill-down stage', async () => {
      signedIn.me = VIEWER_ME;
      listCandidates.mockResolvedValue(PHONE_CANDIDATES);
      renderDashboard();
      const link = await screen.findByRole('link', {
        name: /^Abandoned: no answer: 1 .*View these candidates/,
      });
      expect(link).toHaveAttribute('href', candidatesHref({ statuses: ['abandoned_no_answer'] }));
    });

    it('drops ended-unreachable cycles from the completion denominator, keeps failed', async () => {
      signedIn.me = VIEWER_ME;
      listCandidates.mockResolvedValue(PHONE_CANDIDATES);
      renderDashboard();
      // 8 loaded − Abe (no answer) − Otto (opted out) = 6; Fay (failed) stays
      // in consideration because a failed cycle can be rescreened.
      expect(await screen.findByText(/1 of 6 decided/i)).toBeInTheDocument();
      expect(screen.getByText('17% complete')).toBeInTheDocument();
    });

    it('M013 S02: a dropped-before-screening cycle leaves "In screening", is its own stage, and stays considered', async () => {
      signedIn.me = VIEWER_ME;
      listCandidates.mockResolvedValue([
        // Newest first (the list API's order), so she is in the recent list.
        // The 0125 relabel leaves the candidate `screening`, never `queued`.
        { ...CANDIDATES[0], id: 'p5', name: 'Dropped Dora', status: 'screening', dial_count: 2, phone_state: 'failed', phone_state_reason: 'screening_abandoned' },
        ...PHONE_CANDIDATES,
      ]);
      renderDashboard();
      const hero = await screen.findByRole('group', { name: 'Pipeline' });
      // Still Alice + Dee: Dora's cycle is over, so she is not "In screening".
      expect(within(hero).getByRole('link', { name: 'In screening: 2' })).toBeInTheDocument();
      const link = screen.getByRole('link', {
        name: /^Abandoned: dropped before screening: 1 .*View these candidates/,
      });
      expect(link).toHaveAttribute('href', candidatesHref({ statuses: ['screening_abandoned'] }));
      const recent = screen.getByRole('list', { name: 'Recent candidates, newest first' });
      expect(within(recent).getByText('Abandoned: dropped before screening')).toBeInTheDocument();
      // Like a failed cycle, it can be rescreened: 9 loaded − Abe − Otto = 7.
      expect(screen.getByText(/1 of 7 decided/i)).toBeInTheDocument();
    });
  });

  it('renders the average score linking to the assessed cohort', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    const link = await screen.findByRole('link', { name: /average assessment score 64/i });
    expect(link).toHaveAttribute('href', candidatesHref({ assessed: true }));
    fireEvent.click(link);
    expect(await screen.findByTestId('probe')).toHaveTextContent('assessed=1');
  });

  it('shows a truthful empty state when there is no average score', async () => {
    signedIn.me = VIEWER_ME;
    getCandidatesSummary.mockResolvedValue({
      assessed_count: 0,
      average_score: null,
      recommendation_distribution: { advance: 0, hold: 0, reject: 0 },
    });
    renderDashboard();
    // Shown by both the average-score card and the distribution empty state.
    expect((await screen.findAllByText('No assessments yet')).length).toBeGreaterThanOrEqual(1);
  });

  it('renders the recommendation distribution with navigable segments', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    const table = await screen.findByRole('table', { name: 'Recommendation distribution data' });
    expect(within(table).getByRole('rowheader', { name: /Select/ })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: /Reject/ })).toBeInTheDocument();
    // "Borderline: 0" is not drawn: only recommendations somebody actually got.
    expect(within(table).queryByRole('rowheader', { name: /Borderline/ })).not.toBeInTheDocument();
    // Hovering shows the same word, never the stored value behind it.
    expect(within(table).getByTitle('Select')).toBeInTheDocument();
    expect(table.querySelector('[title="advance"]')).toBeNull();
    const advanceLink = screen.getByRole('link', { name: /Select:.*View these candidates/i });
    expect(advanceLink).toHaveAttribute('href', candidatesHref({ recommendations: ['advance'] }));
    fireEvent.click(advanceLink);
    expect(await screen.findByTestId('probe')).toHaveTextContent('recommendation=advance');
  });

  it('renders a candidate intake trend from created_at', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    expect(
      await screen.findByRole('table', { name: 'Candidates added per day data' }),
    ).toBeInTheDocument();
  });

  it('renders the prioritized work queue from intents joined to candidates', async () => {
    signedIn.me = INTERVIEWER_ME;
    listNotificationIntents.mockResolvedValue({ intents: INTENTS });
    renderDashboard();

    expect(await screen.findByText('Screening ready for review')).toBeInTheDocument();
    const queue = screen.getByRole('region', { name: 'Action queue' });
    const reviewLink = within(queue).getByRole('link', { name: 'Jane Doe' });
    expect(reviewLink).toHaveAttribute('href', '/candidates/c1');
    expect(within(queue).getByText('Consent verified')).toBeInTheDocument();
    expect(within(queue).getByText('Workspace-wide')).toBeInTheDocument();
  });

  it('gates the work queue for viewers and never fetches intents', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    await screen.findByText('Recent candidates');
    expect(listNotificationIntents).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Action items require interviewer or admin access/i),
    ).toBeInTheDocument();
  });

  it('shows the admin Mission Control link only for admins', async () => {
    // Presentational change only: the destination moved from a trailing
    // paragraph ("Open Mission Control →") into a header quick link. The
    // route and the admin gate are unchanged.
    renderDashboard();
    const link = await screen.findByRole('link', { name: 'Mission Control' });
    expect(link).toHaveAttribute('href', '/mission-control');
  });

  it('handles a completely empty pipeline truthfully', async () => {
    signedIn.me = VIEWER_ME;
    listCandidates.mockResolvedValue([]);
    renderDashboard();
    expect(await screen.findByText('No candidates yet')).toBeInTheDocument();
    expect(screen.getAllByText(/will appear here/).length).toBeGreaterThan(0);
  });

  it('leads with the four pipeline figures on one surface, in the order work happens', async () => {
    signedIn.me = VIEWER_ME;
    renderDashboard();
    const hero = await screen.findByRole('group', { name: 'Pipeline' });
    // Each name STARTS with the visible label (WCAG 2.5.3 label in name);
    // the line under the figure is the link's description.
    const links = within(hero).getAllByRole('link');
    expect(links.map((l) => l.getAttribute('aria-label'))).toEqual([
      'Candidates: 4',
      'Awaiting screening: 1',
      'In screening: 1',
      'Awaiting decision: 1',
    ]);
    expect(links[3]).toHaveAccessibleDescription('Screened, ready to review');
    // No card per number.
    expect(hero.querySelector('.glass')).toBeNull();
  });

  it('shows appointment states in words and times as "d MMM, HH:mm IST"', async () => {
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    getPhoneCalendar.mockResolvedValue({
      ...PHONE_CALENDAR,
      count: 1,
      appointments: [
        { id: 'a1', engagement_id: 'e1', starts_at: soon, ends_at: soon, ist_date: '2026-06-05', ist_start: null, ist_end: null, status: 'scheduled', source: 'recruiter', confirmed_at: null, cancel_reason: null, version: 1, created_at: soon, updated_at: soon, engagement_state: null, role_id: null, candidate: { id: 'c1', name: 'Jane Doe' } },
      ],
    });
    renderDashboard();
    const list = await screen.findByRole('list', { name: 'Next phone appointments' });
    expect(within(list).getByText('Scheduled')).toHaveAttribute('title', 'scheduled');
    expect(within(list).getByText(/^\d{1,2} [A-Z][a-z]{2}( \d{4})?, \d{2}:\d{2} IST$/)).toBeInTheDocument();
  });

  it('colours each appointment status the way the phone calendar does', async () => {
    // This panel once forced its own tone on every status. It reads the calendar's
    // vocabulary, so a status cannot be one colour here and another a click away.
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const appt = (id: string, h: number, status: string, name: string) => ({
      id, engagement_id: `e-${id}`, starts_at: at(h), ends_at: at(h + 0.5), ist_date: '2026-06-05', ist_start: null, ist_end: null,
      status, source: 'recruiter', confirmed_at: null, cancel_reason: null, version: 1, created_at: at(0), updated_at: at(0),
      engagement_state: null, role_id: null, candidate: { id: `c-${id}`, name },
    });
    getPhoneCalendar.mockResolvedValue({
      ...PHONE_CALENDAR,
      count: 2,
      appointments: [appt('a1', 2, 'scheduled', 'Jane Doe'), appt('a2', 3, 'confirmed', 'Bob Smith')],
    });
    renderDashboard();
    const list = await screen.findByRole('list', { name: 'Next phone appointments' });
    const badge = (label: string) => within(list).getByText(label).closest('[data-status-badge]');
    expect(badge('Scheduled')).toHaveAttribute('data-status-badge', 'info');
    // Still to come, so underway: green would say the call has been made.
    expect(badge('Confirmed')).toHaveAttribute('data-status-badge', 'info');
  });

  describe('colour that carries meaning', () => {
    /** The figure inside a hero drill-down link. */
    const heroFigure = async (name: string) =>
      (await screen.findByRole('link', { name })).querySelectorAll('p')[1];
    /** The fill of a bar in a named bar list. */
    const barOf = (list: HTMLElement, label: string) =>
      within(list).getByRole('rowheader', { name: new RegExp(`^${label}`) }).querySelector('.data-fill');

    it('prints the hero by meaning, and the plain total in ink', async () => {
      renderDashboard();
      expect(await heroFigure('Candidates: 4')).toHaveClass('text-ink');
      expect(await heroFigure('Awaiting screening: 1')).toHaveClass('text-moving-text');
      expect(await heroFigure('In screening: 1')).toHaveClass('text-moving-text');
      expect(await heroFigure('Awaiting decision: 1')).toHaveClass('text-success-text');
    });

    it('prints a hero figure with nobody in it in ink', async () => {
      listCandidates.mockResolvedValue([]);
      renderDashboard();
      expect(await heroFigure('Awaiting screening: 0')).toHaveClass('text-ink');
      expect(await heroFigure('In screening: 0')).toHaveClass('text-ink');
      expect(await heroFigure('Awaiting decision: 0')).toHaveClass('text-ink');
    });

    it('prints no upcoming call in ink, as it does no overdue one', async () => {
      getPhoneCalendar.mockResolvedValue({ ...PHONE_CALENDAR, count: 0, appointments: [] });
      renderDashboard();
      const panel = await screen.findByRole('region', { name: 'Phone schedule' });
      await within(panel).findByText('Upcoming');
      expect(within(panel).getByText('Upcoming').closest('dl > div')!.querySelector('dd')).toHaveClass('text-ink');
    });

    it('draws each stage in its own step, with the row figures still in ink', async () => {
      listCandidates.mockResolvedValue([
        ...CANDIDATES,
        { ...CANDIDATES[0], id: 'c5', status: 'queued' },
        { ...CANDIDATES[0], id: 'c6', status: 'rejected' },
        { ...CANDIDATES[0], id: 'c7', status: 'consent_declined' },
        { ...CANDIDATES[0], id: 'c8', status: 'queued', phone_state: 'abandoned_no_answer' },
        { ...CANDIDATES[0], id: 'c9', status: 'queued', phone_state: 'failed' },
      ]);
      renderDashboard();
      const list = await screen.findByRole('table', { name: 'Pipeline by stage data' });
      expect(barOf(list, 'New')).toHaveClass('bg-moving-light');
      expect(barOf(list, 'Queued')).toHaveClass('bg-moving');
      expect(barOf(list, 'Screening')).toHaveClass('bg-moving-deep');
      expect(barOf(list, 'Screened')).toHaveClass('bg-ready-light');
      expect(barOf(list, 'Advanced')).toHaveClass('bg-ready');
      expect(barOf(list, 'Rejected')).toHaveClass('bg-closed');
      expect(barOf(list, 'Consent declined')).toHaveClass('bg-closed-light');
      expect(barOf(list, 'Abandoned: no answer')).toHaveClass('bg-unresolved');
      expect(barOf(list, 'Phone screen failed')).toHaveClass('bg-error');
      for (const cell of within(list).getAllByRole('cell').filter((c) => /^\d+$/.test(c.textContent ?? ''))) {
        expect(cell).toHaveClass('text-ink');
      }
    });

    it('gives the assessments aggregate a verdict colour, Reject closed, and the average in ink', async () => {
      getCandidatesSummary.mockResolvedValue({
        ...SUMMARY,
        recommendation_distribution: { advance: 2, hold: 3, reject: 1 },
      });
      renderDashboard();
      const list = await screen.findByRole('table', { name: 'Recommendation distribution data' });
      expect(barOf(list, 'Select')).toHaveClass('bg-success');
      expect(barOf(list, 'Borderline')).toHaveClass('bg-warning');
      expect(barOf(list, 'Reject')).toHaveClass('bg-closed');
      expect(screen.getByText('64')).toHaveClass('text-ink');
    });

    it('prints Upcoming as underway, Overdue only above zero, and All in ink', async () => {
      const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
      const appt = (id: string, h: number) => ({
        id, engagement_id: `e-${id}`, starts_at: at(h), ends_at: at(h + 0.5), ist_date: '2026-06-05', ist_start: null, ist_end: null,
        status: 'scheduled', source: 'recruiter', confirmed_at: null, cancel_reason: null, version: 1, created_at: at(0), updated_at: at(0),
        engagement_state: null, role_id: null, candidate: { id: `c-${id}`, name: 'Jane Doe' },
      });
      getPhoneCalendar.mockResolvedValue({ ...PHONE_CALENDAR, count: 3, appointments: [appt('a1', 2), appt('a2', 3), appt('a3', 4)] });
      const { unmount } = renderDashboard();
      const cell = (label: string, panel: HTMLElement) =>
        within(panel).getByText(label).closest('dl > div')!.querySelector('dd');
      let panel = await screen.findByRole('region', { name: 'Phone schedule' });
      await within(panel).findByText('Upcoming');
      expect(cell('Upcoming', panel)).toHaveClass('text-moving-text');
      expect(cell('Overdue', panel)).toHaveClass('text-ink');
      expect(cell('All', panel)).toHaveClass('text-ink');
      unmount();
      getPhoneCalendar.mockResolvedValue({ ...PHONE_CALENDAR, count: 1, appointments: [appt('a4', -2)] });
      renderDashboard();
      panel = await screen.findByRole('region', { name: 'Phone schedule' });
      await within(panel).findByText('Overdue');
      expect(cell('Overdue', panel)).toHaveClass('text-warning-text');
    });

    it('tones the action queue by meaning, and a verified consent as a good result', async () => {
      listNotificationIntents.mockResolvedValue({ intents: INTENTS });
      renderDashboard();
      const badge = async (label: string) => (await screen.findByText(label)).closest('[data-status-badge]');
      expect(await badge('Screening ready for review')).toHaveAttribute('data-status-badge', 'success');
      expect(await badge('Appeal resolved, review the outcome')).toHaveAttribute('data-status-badge', 'closed');
      expect(await badge('Session quota nearing its limit')).toHaveAttribute('data-status-badge', 'warning');
      expect(await badge('Consent verified')).toHaveAttribute('data-status-badge', 'success');
    });
  });

  it('does not call a capped schedule "All": a truncated load reads as a floor', async () => {
    // The API returns at most 200 rows, earliest first. "All 200" claimed a
    // completeness it did not have.
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    getPhoneCalendar.mockResolvedValue({
      ...PHONE_CALENDAR,
      count: 200,
      truncated: true,
      appointments: [
        { id: 'a0', engagement_id: 'e0', starts_at: at(-2), ends_at: at(-1.5), ist_date: '2026-06-05', ist_start: null, ist_end: null, status: 'scheduled', source: 'recruiter', confirmed_at: null, cancel_reason: null, version: 1, created_at: at(-3), updated_at: at(-3), engagement_state: null, role_id: null, candidate: { id: 'c1', name: 'Jane Doe' } },
        { id: 'a1', engagement_id: 'e1', starts_at: at(2), ends_at: at(2.5), ist_date: '2026-06-05', ist_start: null, ist_end: null, status: 'scheduled', source: 'recruiter', confirmed_at: null, cancel_reason: null, version: 1, created_at: at(0), updated_at: at(0), engagement_state: null, role_id: null, candidate: { id: 'c2', name: 'Bob Smith' } },
      ],
    });
    renderDashboard();
    const strip = await screen.findByRole('group', { name: 'Appointments' });
    const figure = (label: string) =>
      within(strip).getByText(label).closest('dl > div')?.textContent ?? '';
    expect(figure('All')).toContain('200+');
    expect(figure('Upcoming')).toContain('1+');
    // Loaded earliest first and the last row loaded is still ahead: every
    // overdue row is in, so that count stays exact.
    expect(figure('Overdue')).toContain('1');
    expect(figure('Overdue')).not.toContain('+');
    expect(screen.getByText(/A figure with \+ is at least that many/)).toBeInTheDocument();
  });

  it('says only the figures that ARE links open the candidates', async () => {
    renderDashboard();
    await screen.findByRole('group', { name: 'Pipeline' });
    expect(screen.queryByText(/Every figure opens/)).toBeNull();
    expect(
      screen.getByText('Your pipeline from live data. The pipeline figures and bars open the matching candidates.'),
    ).toBeInTheDocument();
  });

  it('lines up the bottoms of the panels that share a row', async () => {
    renderDashboard();
    await screen.findByText('Recent candidates');
    for (const [left, right] of [
      ['Pipeline by stage', 'Assessments'],
      ['Recent candidates', 'Action queue'],
    ]) {
      const a = screen.getByRole('region', { name: left });
      const b = screen.getByRole('region', { name: right });
      expect(a.parentElement).toBe(b.parentElement);
      expect(a.parentElement).not.toHaveClass('items-start');
      expect(a).toHaveClass('h-full');
      expect(b).toHaveClass('h-full');
    }
    expect(screen.getByRole('region', { name: 'Phone schedule' })).toHaveClass('h-full');
  });

  it('never uses an uppercase eyebrow', async () => {
    const { container } = renderDashboard();
    await screen.findByText('Recent candidates');
    expect(container.querySelector('.uppercase')).toBeNull();
  });

  it('has no axe violations on a populated interviewer view', async () => {
    signedIn.me = INTERVIEWER_ME;
    listNotificationIntents.mockResolvedValue({ intents: INTENTS });
    const { container } = renderDashboard();
    await screen.findByText('Recent candidates');
    await expect(container).toHaveNoViolations();
  });

  it('renders under reduced motion without crashing', async () => {
    stubMatchMedia(true, '(prefers-reduced-motion: reduce)');
    listNotificationIntents.mockResolvedValue({ intents: INTENTS });
    renderDashboard();
    expect(await screen.findByText('Recent candidates')).toBeInTheDocument();
    expect(
      screen.getByRole('table', { name: 'Pipeline by stage data' }),
    ).toBeInTheDocument();
  });
});
