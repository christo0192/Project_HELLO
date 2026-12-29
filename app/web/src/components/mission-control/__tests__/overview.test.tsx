/**
 * OverviewSection — truthful ops KPIs/charts.
 * Covers: KPIs derived from real data, maintenance state, charts with
 * sr-only data tables, the not-available panel (no fabricated health/SLO/
 * deployment/queue/cost claims), no emails on this surface, per-source
 * errors with retry, axe.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { missionApi, apiFns } from './apiMock';
import { OverviewSection } from '../OverviewSection';
import { chartStubs } from './renderHelpers';

vi.mock('../../../api', () => ({
  api: missionApi.api,
  ApiError: missionApi.ApiError,
}));

const STATUS = {
  status: 'ok' as const,
  maintenance: { enabled: false, reason: null, updated_at: null },
  updated_at: '2026-01-10T12:00:00Z',
};

const SESSIONS = [
  { id: 's1', candidate_id: 'c1', role_id: null, status: 'completed' as const, created_at: '2026-01-10T10:00:00Z', started_at: null, ended_at: null },
  { id: 's2', candidate_id: 'c2', role_id: null, status: 'in_progress' as const, created_at: '2026-01-10T11:00:00Z', started_at: null, ended_at: null },
  { id: 's3', candidate_id: 'c3', role_id: null, status: 'failed' as const, created_at: '2026-01-09T11:00:00Z', started_at: null, ended_at: null },
];

const ENTRIES = [
  { id: 'e1', email: 'a@interviewkickstart.com', role: 'admin' as const, active: true, linked_user_id: 'u1', linked_at: '2026-01-01T00:00:00Z' },
  { id: 'e2', email: 'b@interviewkickstart.com', role: 'viewer' as const, active: true, linked_user_id: null, linked_at: null },
  { id: 'e3', email: 'c@interviewkickstart.com', role: 'viewer' as const, active: false, linked_user_id: 'u3', linked_at: '2026-01-01T00:00:00Z' },
];

const POLICIES = [
  { id: 'p1', scope: 'global' as const, scope_id: null, mode: 'simulation' as const, max_sessions: 10, max_cost_units: null, cost_units_per_session: 5, warning_percentage: null, period_days: 1, enabled: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
  { id: 'p2', scope: 'candidate' as const, scope_id: 'c-x', mode: 'live' as const, max_sessions: 3, max_cost_units: 100, cost_units_per_session: 8, warning_percentage: 80, period_days: 7, enabled: false, created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' },
];

// Relative timestamps so the 24h audit-window KPI is deterministic.
const NOW = Date.now();
const HOUR = 3_600_000;

const AUDIT = [
  { id: 'a1', action: 'admin_maintenance_toggle', actor_type: 'recruiter', actor_id: 'x', target_type: 'system', target_id: 'y', result: 'success', created_at: new Date(NOW - HOUR).toISOString() },
  { id: 'a2', action: 'allowlist_add', actor_type: 'recruiter', actor_id: 'x', target_type: 'allowlist', target_id: 'y', result: 'success', created_at: new Date(NOW - 2 * HOUR).toISOString() },
  { id: 'a3', action: 'old_event', actor_type: 'recruiter', actor_id: 'x', target_type: 'system', target_id: 'y', result: 'success', created_at: new Date(NOW - 30 * 24 * HOUR).toISOString() },
];

/** The Ashby health payload of an API before M045 S1 (#554): no stall fields. */
const ASHBY_OK = {
  ok: true,
  status: 'healthy',
  reasons: [],
  backlogError: false,
  backlog: { reconcileNoProgressRuns: 0, reconcileLastSuccessAt: new Date(NOW - 4 * 60_000).toISOString() },
  thresholds: { reconcileNoProgressRuns: 3 },
};

function renderOverview() {
  return render(<OverviewSection />);
}

/**
 * The cell of the headline strip holding the figure with this label: its
 * label, number and context, and nothing of its neighbours. The six figures
 * share one surface now, so a card-shaped `.closest('.glass')` would return
 * all of them at once.
 */
function figureCell(label: string): HTMLElement {
  const term = screen.getAllByText(label).find((el) => el.closest('dl > div'));
  if (!term) throw new Error(`no headline figure labelled "${label}"`);
  return term.closest('dl > div') as HTMLElement;
}

describe('OverviewSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chartStubs();
    apiFns.status.mockResolvedValue(STATUS);
    apiFns.listAdminSessions.mockResolvedValue({ sessions: SESSIONS });
    apiFns.listAdminAllowlist.mockResolvedValue({ entries: ENTRIES });
    apiFns.listAdminQuotas.mockResolvedValue({ policies: POLICIES });
    apiFns.listAdminAudit.mockResolvedValue({ audit: AUDIT });
    apiFns.getAshbyHealth.mockResolvedValue(ASHBY_OK);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('colour that carries meaning', () => {
    const figureOf = (label: string) => figureCell(label).querySelector('dd');
    const barOf = (label: string) =>
      screen.getByRole('rowheader', { name: new RegExp(`^${label}`) }).querySelector('.data-fill');

    it('prints Active sessions as underway, and every other total in ink', async () => {
      renderOverview();
      await screen.findByRole('table', { name: 'Access entries summary data' });
      await waitFor(() => expect(figureOf('Active sessions')).toHaveClass('text-moving-text'));
      for (const label of ['Sessions', 'Linked access', 'Quota policies enabled', 'Audit events · 24h']) {
        expect(figureOf(label), label).toHaveClass('text-ink');
      }
    });

    it('prints no active session in ink: a zero says nothing is underway', async () => {
      apiFns.listAdminSessions.mockResolvedValue({ sessions: [] });
      renderOverview();
      await waitFor(() => expect(figureOf('Active sessions')).toHaveTextContent('0'));
      expect(figureOf('Active sessions')).toHaveClass('text-ink');
    });

    it('draws Linked as ready, Pending as unresolved and Disabled as closed', async () => {
      renderOverview();
      await screen.findByRole('table', { name: 'Access entries summary data' });
      expect(barOf('Linked')).toHaveClass('bg-success');
      expect(barOf('Pending')).toHaveClass('bg-warning');
      expect(barOf('Disabled')).toHaveClass('bg-closed');
    });

    it('draws the session mix by meaning, and a plain fact in ink', async () => {
      apiFns.listAdminSessions.mockResolvedValue({
        sessions: ['waiting', 'in_progress', 'completed', 'cancelled', 'expired', 'failed'].map((status, i) => ({
          ...SESSIONS[0],
          id: `s-${i}`,
          status,
        })),
      });
      renderOverview();
      await screen.findByRole('table', { name: 'Session status data' });
      expect(barOf('Waiting')).toHaveClass('bg-moving');
      expect(barOf('In progress')).toHaveClass('bg-moving');
      expect(barOf('Completed')).toHaveClass('bg-success');
      expect(barOf('Cancelled')).toHaveClass('bg-closed');
      expect(barOf('Expired')).toHaveClass('bg-closed');
      expect(barOf('Failed')).toHaveClass('bg-error');
      await screen.findByRole('table', { name: 'Quota policy state data' });
      expect(barOf('Global scope')).toHaveClass('bg-ink');
    });

    it('prints Operational as a ready badge', async () => {
      apiFns.status.mockResolvedValue({ ...STATUS, status: 'ok', maintenance: { enabled: false } });
      renderOverview();
      const badge = (await screen.findByText('Operational')).closest('[data-status-badge]');
      expect(badge).toHaveAttribute('data-status-badge', 'success');
    });
  });

  it('does not count an interview that waits for its next call (0269) as an active session', async () => {
    apiFns.listAdminSessions.mockResolvedValue({
      sessions: [
        { ...SESSIONS[0], id: 's-on', status: 'in_progress' },
        { ...SESSIONS[0], id: 's-kept', status: 'in_progress', between_calls: true },
      ],
    });
    renderOverview();
    await waitFor(() => expect(figureCell('Active sessions').querySelector('dd')).toHaveTextContent('1'));
    expect(figureCell('Sessions').querySelector('dd')).toHaveTextContent('2');
  });

  it('derives every KPI from the returned data', async () => {
    renderOverview();
    await screen.findByText('Service state');

    // Every KPI card resolves from its OWN fetch, so they settle independently.
    // Asserting the remaining cards synchronously after only the first has
    // settled is a mount-effect race — the same class as the SessionDetailPage
    // (#55) and MissionControlPage (#59) repairs. Under a loaded parallel run
    // the default 1s waitFor budget also expires before the first card paints,
    // so the whole group is settled together with an explicit budget.
    const KPI_TIMEOUT = { timeout: 10_000 };

    await waitFor(() => {
      expect(within(figureCell('Sessions')).getByText('3')).toBeInTheDocument();
    }, KPI_TIMEOUT);

    await waitFor(() => {
      expect(within(figureCell('Active sessions')).getByText('1')).toBeInTheDocument();
      expect(within(figureCell('Linked access')).getByText('1')).toBeInTheDocument();
      expect(within(figureCell('Quota policies enabled')).getByText('1')).toBeInTheDocument();

      // Audit: 2 events in the last 24h within the 50-row page (a3 is old).
      const audit = figureCell('Audit events · 24h');
      expect(within(audit).getByText('2')).toBeInTheDocument();
      expect(within(audit).getByText('Within the 50 most recent events')).toBeInTheDocument();
    }, KPI_TIMEOUT);
  });

  const fullPage = () => Array.from({ length: 100 }, (_, i) => ({ ...SESSIONS[0], id: `s-${i}` }));

  it('says the session figures cover one page when the API says it cut the list', async () => {
    // GET /api/admin/sessions answers at most 100 rows and no total, so at 5,000
    // sessions "100" must not read as the size of the workspace.
    apiFns.listAdminSessions.mockResolvedValue({ sessions: fullPage(), truncated: true });
    renderOverview();
    await waitFor(() => {
      expect(within(figureCell('Sessions')).getByText('100')).toBeInTheDocument();
    }, { timeout: 10_000 });
    expect(within(figureCell('Sessions')).getByText('The 100 most recently updated')).toBeInTheDocument();
    expect(within(figureCell('Active sessions')).getByText('Within the 100 most recently updated')).toBeInTheDocument();
    expect(screen.getByText('The 100 most recently updated sessions, largest first.')).toBeInTheDocument();
  });

  it('claims no cut on a full page that is the whole list', async () => {
    apiFns.listAdminSessions.mockResolvedValue({ sessions: fullPage(), truncated: false });
    renderOverview();
    await waitFor(() => {
      expect(within(figureCell('Sessions')).getByText('100')).toBeInTheDocument();
    }, { timeout: 10_000 });
    expect(within(figureCell('Sessions')).getByText('In the admin session view')).toBeInTheDocument();
    expect(screen.queryByText(/most recently updated/)).toBeNull();
  });

  it('claims no cut on a session page that is not full', async () => {
    renderOverview();
    await waitFor(() => {
      expect(within(figureCell('Sessions')).getByText('3')).toBeInTheDocument();
    }, { timeout: 10_000 });
    expect(within(figureCell('Sessions')).getByText('In the admin session view')).toBeInTheDocument();
    expect(screen.queryByText(/most recently updated/)).toBeNull();
  });

  it('renders the maintenance state from /api/status', async () => {
    renderOverview();
    await screen.findByText('Service state');
    expect(screen.getByText('Operational')).toBeInTheDocument();
    expect(screen.getByText('No maintenance window is active.')).toBeInTheDocument();
  });

  it('renders charts with sr-only data tables as the authoritative data', async () => {
    renderOverview();
    await screen.findByText('Session status mix');
    // The status mix is a bar list now: a visible table, one row header per
    // status, ranked by count.
    const statusTable = await screen.findByRole('table', { name: 'Session status data' });
    expect(within(statusTable).getByRole('rowheader', { name: 'Completed' })).toBeInTheDocument();
    expect(within(statusTable).getByRole('rowheader', { name: 'In progress' })).toBeInTheDocument();

    const activityTable = await screen.findByRole('table', { name: 'Sessions created per day data' });
    expect(within(activityTable).getAllByRole('row').length).toBeGreaterThan(1);
  });

  it('shows the not-available panel instead of fabricating health/SLO/deploy/queue/cost claims', async () => {
    renderOverview();
    await screen.findByText('Operational areas without source data');
    expect(screen.getByText('Provider health')).toBeInTheDocument();
    expect(screen.getByText('Uptime / SLO')).toBeInTheDocument();
    expect(screen.getByText('Deployment status')).toBeInTheDocument();
        expect(screen.getByText('Cost')).toBeInTheDocument();
    // No invented numbers: no % uptime, no SLO, no $ amounts anywhere.
    expect(screen.queryByText(/% uptime|99\.\d+%/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/deploying|rolling out/i)).not.toBeInTheDocument();
    // Named once, in one line: five "Not available" pills gave five missing
    // signals the weight of five present ones.
    expect(screen.queryByText('Not available')).not.toBeInTheDocument();
    expect(screen.getByText(/does not estimate them/)).toBeInTheDocument();
  });

  it('shows the headline figures as one strip, not a card each', async () => {
    const { container } = renderOverview();
    await screen.findByText('Service state');
    const strip = screen.getByRole('group', { name: 'Operations at a glance' });
    expect(within(strip).getAllByRole('term').map((t) => t.textContent)).toEqual([
      'Service state',
      'Sessions',
      'Active sessions',
      'Linked access',
      'Quota policies enabled',
      'Audit events · 24h',
    ]);
    expect(strip.querySelector('.glass')).toBeNull();
    expect(container.querySelector('.uppercase')).toBeNull();
  });

  it('gives the two chart cards in each row one bottom edge', async () => {
    // `items-start` left each 2×2 row ragged: a short bar list beside a
    // 200px line chart. The row stretches and each card fills it.
    renderOverview();
    await screen.findByText('Session status mix');
    const rows = [
      ['Session status mix', 'Session activity'],
      ['Access entries', 'Quota policy state'],
    ];
    for (const [left, right] of rows) {
      const a = screen.getByRole('region', { name: left });
      const b = screen.getByRole('region', { name: right });
      expect(a.parentElement).toBe(b.parentElement);
      expect(a.parentElement).not.toHaveClass('items-start');
      expect(a).toHaveClass('h-full');
      expect(b).toHaveClass('h-full');
    }
  });

  it('never renders email addresses on the overview surface', async () => {
    renderOverview();
    await screen.findByText('Access entries');
    expect(screen.queryByText(/@interviewkickstart\.com/)).not.toBeInTheDocument();
    // The summary shows counts only.
    expect(screen.getAllByText('Linked').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Pending').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Disabled').length).toBeGreaterThan(0);
  });

  it('shows per-source errors with retry instead of fabricated numbers', async () => {
    apiFns.listAdminSessions.mockRejectedValue(new missionApi.ApiError('sessions down', 500));
    apiFns.listAdminQuotas.mockRejectedValue(new missionApi.ApiError('quotas down', 500));
    renderOverview();
    await screen.findByText('Session status mix');
    expect(await screen.findByText(/Session status mix: sessions down/)).toBeInTheDocument();
    expect(await screen.findByText(/Quota policy state: quotas down/)).toBeInTheDocument();
    // A failed source's figure is never claimed: "—" and why, not a 0 it
    // did not measure (it used to print "Sessions 0").
    const sessions = figureCell('Sessions');
    expect(within(sessions).getByText('—')).toBeInTheDocument();
    expect(within(sessions).getByText("Couldn't load")).toBeInTheDocument();
    expect(within(sessions).queryByText('0')).not.toBeInTheDocument();
  });

  describe('a source that has not answered', () => {
    const neverAnswers = () => new Promise<never>(() => {});
    /** The other sources are in, so anything still loading is that source's own doing. */
    const othersIn = () =>
      waitFor(() => expect(within(figureCell('Linked access')).getByText('1')).toBeInTheDocument(), {
        timeout: 10_000,
      });

    it('prints no session count while the read is out', async () => {
      apiFns.listAdminSessions.mockReturnValue(neverAnswers());
      renderOverview();
      await othersIn();
      for (const label of ['Sessions', 'Active sessions']) {
        expect(within(figureCell(label)).getByText('Loading')).toBeInTheDocument();
        expect(within(figureCell(label)).queryByText('0')).not.toBeInTheDocument();
      }
      expect(screen.getByText('Sessions in the admin view, largest first.')).toBeInTheDocument();
      expect(screen.queryByText(/^0 sessions/)).not.toBeInTheDocument();
      expect(screen.queryByText('No sessions yet')).not.toBeInTheDocument();
    });

    it('prints no session count once the read has failed', async () => {
      apiFns.listAdminSessions.mockRejectedValue(new missionApi.ApiError('sessions down', 500));
      renderOverview();
      await screen.findByText(/Session status mix: sessions down/);
      expect(screen.getByText('Sessions in the admin view, largest first.')).toBeInTheDocument();
      expect(screen.queryByText(/^0 sessions/)).not.toBeInTheDocument();
    });

    it('keeps the count once the read has answered', async () => {
      renderOverview();
      expect(await screen.findByText('3 sessions in the admin view, largest first.')).toBeInTheDocument();
    });

    it('says nothing about quotas until their read answers, while the rest fill in', async () => {
      apiFns.listAdminQuotas.mockReturnValue(neverAnswers());
      renderOverview();
      await othersIn();
      expect(within(figureCell('Sessions')).getByText('3')).toBeInTheDocument();
      expect(within(figureCell('Quota policies enabled')).getByText('Loading')).toBeInTheDocument();
      expect(within(figureCell('Quota policies enabled')).queryByText('0')).not.toBeInTheDocument();
      expect(screen.queryByText('No quota policies configured')).not.toBeInTheDocument();
      expect(screen.queryByText('Quota enforcement is off.')).not.toBeInTheDocument();
    });
  });

  it('never prints a raw code beside a source label', async () => {
    apiFns.listAdminSessions.mockRejectedValue(new missionApi.ApiError('service_unavailable', 503));
    renderOverview();
    expect(await screen.findByText(/Session status mix: HIKU could not complete this/)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('service_unavailable');
    expect(figureCell('Sessions').querySelector('[title="service_unavailable"]')).toBeNull();
  });

  it('recovers via the per-source retry', async () => {
    apiFns.listAdminSessions.mockRejectedValueOnce(new missionApi.ApiError('sessions down', 500));
    renderOverview();
    await screen.findByText(/Session status mix: sessions down/);
    const retry = screen.getAllByRole('button', { name: /try again/i })[0];
    fireEvent.click(retry);
    expect(await screen.findByText('Session status mix')).toBeInTheDocument();
    await waitFor(() => {
      expect(apiFns.listAdminSessions).toHaveBeenCalledTimes(2);
    });
  });

  describe('M045 S1w: the Ashby sync line', () => {
    const line = () => document.querySelector('[data-ashby-sync]') as HTMLElement;

    it('reads the Ashby health once, beside the other sources, and says OK with the last success', async () => {
      renderOverview();
      await waitFor(() => expect(line()).toHaveAttribute('data-ashby-sync', 'ok'));
      expect(line()).toHaveAttribute('role', 'status');
      expect(line()).toHaveTextContent('Ashby sync: OK, last success 4 minutes ago');
      expect(line().querySelector('p')).toHaveClass('text-ink-secondary');
      expect(apiFns.getAshbyHealth).toHaveBeenCalledTimes(1);
    });

    it('holds an empty status region until the read answers, so the line is announced', () => {
      apiFns.getAshbyHealth.mockReturnValue(new Promise(() => {}));
      renderOverview();
      expect(line()).toHaveAttribute('role', 'status');
      expect(line()).toHaveAttribute('data-ashby-sync', 'loading');
      expect(line()).toBeEmptyDOMElement();
    });

    it('says blocked, with the code and the next retry, in the warning tone (an API with #554)', async () => {
      apiFns.getAshbyHealth.mockResolvedValue({
        ...ASHBY_OK,
        status: 'degraded',
        reasons: ['reconciliation_blocked'],
        backlog: {
          ...ASHBY_OK.backlog,
          reconcileBlockedCode: 'sync_token_invalid',
          reconcileBlockedSince: '2026-12-11T08:32:00.000Z',
          reconcileNextRetryAt: '2026-12-11T09:04:00.000Z',
          reconcileStalledReason: 'blocked',
          reconcileStalledSince: '2026-12-11T08:32:00.000Z',
          reconcileSyncDegraded: true,
        },
      });
      renderOverview();
      await waitFor(() => expect(line()).toHaveAttribute('data-ashby-sync', 'blocked'));
      expect(line()).toHaveTextContent(/^Ashby sync: blocked since .+: Ashby rejected the sync token\. Next retry .+$/);
      expect(line()).not.toHaveTextContent('sync_token_invalid');
      // The exact code is one hover away.
      expect(line().querySelector('p')).toHaveAttribute('title', 'sync_token_invalid');
      expect(line().querySelector('p')).toHaveClass('text-warning-text');
    });

    it('says the status could not be read when the read fails, never OK', async () => {
      apiFns.getAshbyHealth.mockRejectedValue(new missionApi.ApiError('forbidden', 403));
      renderOverview();
      await waitFor(() => expect(line()).toHaveTextContent('Ashby sync: status could not be read'));
    });

    it('reads it again on Refresh overview', async () => {
      renderOverview();
      await waitFor(() => expect(line()).toHaveAttribute('data-ashby-sync', 'ok'));
      fireEvent.click(screen.getByRole('button', { name: 'Refresh overview' }));
      await waitFor(() => expect(apiFns.getAshbyHealth).toHaveBeenCalledTimes(2));
    });
  });

  it('has no axe violations', async () => {
    const { container } = renderOverview();
    await screen.findByText('Service state');
    await screen.findByText(/^Ashby sync: OK/);
    await expect(container).toHaveNoViolations();
  });

  it('has no axe violations with the Ashby sync line in its warning state', async () => {
    apiFns.getAshbyHealth.mockResolvedValue({
      ...ASHBY_OK,
      status: 'degraded',
      reasons: ['reconciliation_halted'],
      backlog: { ...ASHBY_OK.backlog, reconcileStalledReason: 'halted', reconcileStalledSince: '2026-12-11T08:32:00.000Z' },
    });
    const { container } = renderOverview();
    await screen.findByText(/^Ashby sync: halted since .+, waiting for an operator$/);
    await expect(container).toHaveNoViolations();
  });
});
