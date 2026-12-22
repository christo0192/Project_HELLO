/**
 * M045 S14 (builder E): Mission Control's sections on the browser data cache (lib/query/admin.ts).
 *
 *   - a revisit inside the fresh window shows the held answer at once and makes no request;
 *   - two sections reading one endpoint share one answer;
 *   - Refresh still asks, as today;
 *   - an audited read (the Ashby stage catalogue) is read once per visit, painted first, never on focus;
 *   - a write marks what it changes stale, here and on other pages' areas;
 *   - input nobody has saved survives a read that lands behind it;
 *   - a refused read (403) shows today's error state and leaves no answer behind.
 * Every fixture is made up.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api-client';
import { createAppQueryClient } from './client';
import { areaKeys, queryKeys, queryPrefix } from './keys';
import { ADMIN_READS, adminAuditQuery } from './admin';
import { ADMIN, signedIn } from '../../test/signed-in';
import { QuotasSection } from '../../components/mission-control/QuotasSection';
import { OverviewSection } from '../../components/mission-control/OverviewSection';
import { StagesSection } from '../../components/mission-control/StagesSection';
import { SessionsSection } from '../../components/mission-control/SessionsSection';
import { MaintenanceSection } from '../../components/mission-control/MaintenanceSection';
import { AccessSection } from '../../components/mission-control/AccessSection';
import { catalogResponse } from '../../components/mission-control/__tests__/stagesFixture';
import { chartStubs } from '../../components/mission-control/__tests__/renderHelpers';

const fns = vi.hoisted(() => ({
  status: vi.fn(),
  listAdminSessions: vi.fn(),
  listAdminAllowlist: vi.fn(),
  listAdminQuotas: vi.fn(),
  listAdminAudit: vi.fn(),
  getAshbyHealth: vi.fn(),
  listAshbyStageCatalog: vi.fn(),
  overrideSession: vi.fn(),
  createQuotaPolicy: vi.fn(),
  updateQuotaPolicy: vi.fn(),
  updateAdminAllowlistEntry: vi.fn(),
  // 0232: the Overview's LiveKit usage card. Ok and below the 70% line.
  getLiveKitUsage: vi.fn(() =>
    Promise.resolve({
        state: 'ok',
        month_start: '2026-12-01',
        computed_at: '2026-12-10T12:00:00.000Z',
        plan_label: 'ship',
        warn_percent: 70,
        alert_percent: 90,
        level: 'ok',
        worst_meter: 'sip',
        webrtc: { used_minutes: 5113, phone_minutes: 5113, browser_minutes: 0, allowance_minutes: 150000, percent: 3.4, projected_percent: 10.5 },
        sip: { used_minutes: 2942, allowance_minutes: 5000, percent: 58.8, projected_percent: 85.3 },
        cloud_calls: 4583,
        live_calls: 0,
        startup_seconds: 19,
      }),
  ),
}));

vi.mock('../../api', async () => {
  const client = await import('../api-client');
  return { api: fns, ApiError: client.ApiError };
});

vi.mock('../auth', async (importOriginal) =>
  (await import('../../test/signed-in')).authModuleWith(await importOriginal()),
);

/** The prefix the sections compute here: no session user outside the provider, the admin's role. */
const P = queryPrefix(null, 'admin');
const key = (name: string, query = '') => queryKeys.admin(P, name, query);

const OK_STATUS = { status: 'ok' as const, maintenance: null, updated_at: '2026-12-01T00:00:00Z' };
const POLICIES = [
  { id: 'p1', scope: 'global' as const, scope_id: null, mode: 'simulation' as const, max_sessions: 10, max_cost_units: null, cost_units_per_session: 5, warning_percentage: null, period_days: 1, enabled: false, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
];
const SESSIONS = {
  sessions: [
    { id: 's-0001-aaaa', candidate_id: 'c-0001-aaaa', role_id: 'r1', status: 'waiting', created_at: '2026-12-01T00:00:00Z', started_at: null, ended_at: null },
  ],
  truncated: false,
};
const ENTRIES = [
  { id: 'e1', email: 'admin@example.com', role: 'admin' as const, active: true, linked_user_id: 'u-admin', linked_at: '2026-01-01T00:00:00Z' },
  { id: 'e2', email: 'second@example.com', role: 'admin' as const, active: true, linked_user_id: 'u-2', linked_at: '2026-01-01T00:00:00Z' },
  { id: 'e3', email: 'person@example.com', role: 'interviewer' as const, active: true, linked_user_id: null, linked_at: null },
];

const clients: QueryClient[] = [];
function newClient(): QueryClient {
  const client = createAppQueryClient();
  clients.push(client);
  return client;
}

function within_(client: QueryClient, ui: ReactElement) {
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

/** Make a held answer older than any fresh window. */
function age(client: QueryClient, queryKey: readonly unknown[]) {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (!query) throw new Error('nothing held');
  query.setState({ ...query.state, dataUpdatedAt: Date.now() - 60 * 60_000 });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  signedIn.me = ADMIN;
  fns.status.mockResolvedValue(OK_STATUS);
  fns.listAdminSessions.mockResolvedValue(SESSIONS);
  fns.listAdminAllowlist.mockResolvedValue({ entries: ENTRIES });
  fns.listAdminQuotas.mockResolvedValue({ policies: POLICIES });
  fns.listAdminAudit.mockResolvedValue({ audit: [] });
  fns.getAshbyHealth.mockResolvedValue({ ok: true, status: 'ok', reasons: [] });
  fns.listAshbyStageCatalog.mockResolvedValue(catalogResponse());
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  signedIn.me = null;
});

describe('a revisit inside the fresh window', () => {
  it('shows the held quota policies at once and makes no request', async () => {
    const client = newClient();
    const first = within_(client, <QuotasSection />);
    await screen.findByText('Quota policies');
    first.unmount();
    within_(client, <QuotasSection />);
    expect(screen.queryByText('Loading quota policies…')).toBeNull();
    expect(screen.getByText('Quota policies')).toBeInTheDocument();
    await settle();
    expect(fns.listAdminQuotas).toHaveBeenCalledTimes(1);
  });

  it('shares one answer between two sections reading the same endpoint', async () => {
    chartStubs();
    const client = newClient();
    const quotas = within_(client, <QuotasSection />);
    await screen.findByText('Quota policies');
    quotas.unmount();
    within_(client, <OverviewSection />);
    await waitFor(() => expect(fns.status).toHaveBeenCalledTimes(1));
    await settle();
    // The Overview read the five it did not hold, and not the quota policies.
    expect(fns.listAdminQuotas).toHaveBeenCalledTimes(1);
    expect(fns.listAdminSessions).toHaveBeenCalledTimes(1);
    expect(fns.listAdminAllowlist).toHaveBeenCalledTimes(1);
    expect(fns.listAdminAudit).toHaveBeenCalledWith(50, 0);
    expect(client.getQueryData(key(ADMIN_READS.audit, adminAuditQuery(50, 0)))).toEqual({ audit: [] });
  });

  it('still asks when the person presses Refresh', async () => {
    const client = newClient();
    within_(client, <QuotasSection />);
    await screen.findByText('Quota policies');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(fns.listAdminQuotas).toHaveBeenCalledTimes(2));
  });

  it('after the fresh window shows the held answer and reads again behind it', async () => {
    const client = newClient();
    const first = within_(client, <QuotasSection />);
    await screen.findByText('Quota policies');
    first.unmount();
    age(client, key(ADMIN_READS.quotas));
    within_(client, <QuotasSection />);
    expect(screen.queryByText('Loading quota policies…')).toBeNull();
    await waitFor(() => expect(fns.listAdminQuotas).toHaveBeenCalledTimes(2));
  });

  it('a failed read behind a held answer shows the error state a first visit shows', async () => {
    const client = newClient();
    const first = within_(client, <QuotasSection />);
    await screen.findByText('Quota policies');
    first.unmount();
    age(client, key(ADMIN_READS.quotas));
    fns.listAdminQuotas.mockRejectedValueOnce(new ApiError('down', 503));
    within_(client, <QuotasSection />);
    expect(await screen.findByText(/Quota policies couldn't load/)).toBeInTheDocument();
  });
});

describe('an audited read (the Ashby stage catalogue)', () => {
  it('is read once per visit, painted from the held answer first, and never on focus', async () => {
    const client = newClient();
    const first = within_(client, <StagesSection />);
    await screen.findByRole('button', { name: 'What R1 counts as R1' });
    expect(fns.listAshbyStageCatalog).toHaveBeenCalledTimes(1);
    first.unmount();

    within_(client, <StagesSection />);
    // Painted at once from the held answer, while this visit's one read runs.
    expect(screen.queryByText('Loading stages…')).toBeNull();
    expect(screen.getByRole('button', { name: 'What R1 counts as R1' })).toBeInTheDocument();
    await waitFor(() => expect(fns.listAshbyStageCatalog).toHaveBeenCalledTimes(2));

    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
    await settle();
    expect(fns.listAshbyStageCatalog).toHaveBeenCalledTimes(2);
  });
});

describe('after a write', () => {
  it('a session override marks every sessions view and the candidates it touches stale', async () => {
    fns.overrideSession.mockResolvedValue({ ok: true, prior_status: 'waiting' });
    const client = newClient();
    // Answers other pages hold: a candidate list, a candidate record, the Dashboard.
    client.setQueryData(queryKeys.candidateList(P, null), []);
    client.setQueryData(queryKeys.candidate(P, 'c-0001-aaaa'), { candidate: {} });
    client.setQueryData(queryKeys.dashboardSummary(P, 'legacy'), {});
    client.setQueryData(key(ADMIN_READS.sessions, 'status=waiting'), SESSIONS);

    within_(client, <SessionsSection />);
    await screen.findByRole('heading', { name: 'Sessions' });
    fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value: 'stuck' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply override' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm override' }));
    await waitFor(() => expect(fns.overrideSession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fns.listAdminSessions).toHaveBeenCalledTimes(2));

    for (const queryKey of [
      queryKeys.candidateList(P, null),
      queryKeys.candidate(P, 'c-0001-aaaa'),
      queryKeys.dashboardSummary(P, 'legacy'),
      key(ADMIN_READS.sessions, 'status=waiting'),
    ]) {
      expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    // The re-read after the override replaced the list this section shows: fresh again.
    expect(client.getQueryState(key(ADMIN_READS.sessions))?.isInvalidated).toBe(false);
    expect(areaKeys.candidates(P)).toEqual(queryKeys.candidateList(P, null).slice(0, 4));
  });

  it('a quota policy change marks the Overview’s held copy stale, so its next visit reads again', async () => {
    chartStubs();
    fns.updateQuotaPolicy.mockResolvedValue({ ok: true, id: 'p1' });
    fns.listAdminQuotas
      .mockImplementationOnce(() => Promise.resolve({ policies: POLICIES }))
      .mockImplementationOnce(() => Promise.reject(new ApiError('down', 503)));
    const client = newClient();
    const quotas = within_(client, <QuotasSection />);
    await screen.findByText('Quota policies');
    const row = document.querySelector('[data-policy-row="p1"]') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Enable' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm enable' }));
    await waitFor(() => expect(fns.updateQuotaPolicy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fns.listAdminQuotas).toHaveBeenCalledTimes(2));
    quotas.unmount();
    // The re-read failed, so the held copy is still the old one: it must not count as fresh.
    expect(client.getQueryState(key(ADMIN_READS.quotas))?.isInvalidated).toBe(true);
    fns.listAdminQuotas.mockResolvedValue({ policies: POLICIES });
    within_(client, <OverviewSection />);
    await waitFor(() => expect(fns.listAdminQuotas).toHaveBeenCalledTimes(3));
  });
});

describe('input nobody has saved', () => {
  it('the maintenance reason survives a read that lands behind the held state', async () => {
    const client = newClient();
    client.setQueryData(key(ADMIN_READS.status), OK_STATUS);
    age(client, key(ADMIN_READS.status));
    let answer!: (value: unknown) => void;
    fns.status.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));

    within_(client, <MaintenanceSection />);
    const reason = screen.getByLabelText('Reason (required)');
    fireEvent.change(reason, { target: { value: 'planned window' } });
    await act(async () => {
      answer({
        status: 'maintenance',
        maintenance: { enabled: true, reason: 'someone else', updated_at: '2026-12-01T01:00:00Z' },
        updated_at: '2026-12-01T01:00:00Z',
      });
    });
    // The state shown is the new one; the typed reason is untouched.
    expect((await screen.findAllByText('Maintenance mode')).length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Reason (required)')).toHaveValue('planned window');
  });

  it('an access row changed and not saved survives a read that lands behind the held list', async () => {
    const client = newClient();
    client.setQueryData(key(ADMIN_READS.allowlist), { entries: ENTRIES });
    age(client, key(ADMIN_READS.allowlist));
    let answer!: (value: unknown) => void;
    fns.listAdminAllowlist.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));

    within_(client, <AccessSection />);
    const row = screen.getByText('person@example.com').closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByLabelText(/Active for person@example.com/));
    expect(within(row).getByRole('button', { name: 'Save' })).toBeEnabled();
    await act(async () => {
      answer({ entries: ENTRIES });
    });
    const after = screen.getByText('person@example.com').closest('tr') as HTMLElement;
    expect(within(after).getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(within(after).getByLabelText(/Active for person@example.com/)).not.toBeChecked();
  });
});

describe('a refused read (403)', () => {
  it('shows today’s error state and leaves no answer behind once the section goes', async () => {
    const client = newClient();
    client.setQueryData(key(ADMIN_READS.quotas), { policies: POLICIES });
    age(client, key(ADMIN_READS.quotas));
    fns.listAdminQuotas.mockRejectedValue(new ApiError('forbidden', 403));
    const view = within_(client, <QuotasSection />);
    expect(await screen.findByText(/Quota policies couldn't load/)).toBeInTheDocument();
    expect(screen.queryByText('Quota policies')).toBeNull();
    view.unmount();
    expect(client.getQueryState(key(ADMIN_READS.quotas))).toBeUndefined();
  });
});
