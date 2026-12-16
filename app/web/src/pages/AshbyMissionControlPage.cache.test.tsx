/**
 * M045 S14 (builder E): Ashby Mission Control on the browser data cache (lib/query/admin.ts).
 *
 * The mapping, workflow and live job lists are AUDITED reads: still read once per visit, as today, with
 * the last visit's lists painted first. The roles list writes nothing and is shared: a revisit inside its
 * fresh window does not ask again, but opening Add mapping still does (a role made a minute ago must be
 * pickable). A write marks what it changes elsewhere stale. Every fixture is made up.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AshbyMissionControlPage } from './AshbyMissionControlPage';
import { createAppQueryClient } from '../lib/query/client';
import { areaKeys, queryKeys, queryPrefix } from '../lib/query/keys';
import { sessionKeys } from '../lib/query/sessions';
import { ADMIN, signedIn } from '../test/signed-in';

const fns = vi.hoisted(() => ({
  listAshbyMappings: vi.fn(),
  listAshbyWorkflows: vi.fn(),
  listAshbyJobs: vi.fn(),
  listRoles: vi.fn(),
  pauseAshbyMapping: vi.fn(),
  createAshbyMapping: vi.fn(),
  archiveAshbyMapping: vi.fn(),
}));

// 0208: the Calling rules read goes through `apiClient.request`, not `api`: one more read on the
// TA Screening view (once per visit). Stubbed here; calling-rules.test.tsx and the e2e cover it.
vi.mock('../lib/phone-routing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/phone-routing')>()),
  getPhoneRouting: vi.fn(async () => ({ available: false, lanesEnabled: true, reason: 'database_not_ready' })),
}));

vi.mock('../api', async () => {
  const client = await import('../lib/api-client');
  return { api: fns, ApiError: client.ApiError };
});

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);

const P = queryPrefix(null, 'admin');

const MAPPINGS = {
  ok: true,
  mappings: [
    { id: 'm1', externalJobId: 'job_1', status: 'enabled', statusReason: null, deliveryMode: 'both', hasAiStage: true, hasTaStage: true, label: null, roleId: '11111111-1111-4111-8111-111111111111', updatedAt: '2026-08-13T00:00:00Z' },
  ],
};
const WORKFLOWS = { ok: true, workflows: [] };
const JOBS = {
  ok: true,
  truncated: false,
  jobs: [{ id: 'job_1', title: 'Account Executive', status: 'Open', openedAt: '2026-07-01T12:00:00Z' }],
};
const ROLES = [
  { id: '11111111-1111-4111-8111-111111111111', title: 'Sales Advisor', agent_name: 'Sales v1 hiring', jd: '', required_skills: [], screening_template: [], is_active: true, created_at: '2026-09-01T00:00:00Z' },
];

const clients: QueryClient[] = [];
function renderPage(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/ashby-mission-control']}>
        <AshbyMissionControlPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
function newClient(): QueryClient {
  const client = createAppQueryClient();
  clients.push(client);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  signedIn.me = ADMIN;
  fns.listAshbyMappings.mockResolvedValue(MAPPINGS);
  fns.listAshbyWorkflows.mockResolvedValue(WORKFLOWS);
  fns.listAshbyJobs.mockResolvedValue(JOBS);
  fns.listRoles.mockResolvedValue(ROLES);
  fns.pauseAshbyMapping.mockResolvedValue({ ok: true, status: 'paused' });
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  signedIn.me = null;
});

describe('Ashby Mission Control on the data cache', () => {
  it('paints the last visit’s lists at once, reads the audited lists once per visit, and not the fresh roles', async () => {
    const client = newClient();
    const first = renderPage(client);
    await screen.findByText('Account Executive');
    await waitFor(() => expect(fns.listRoles).toHaveBeenCalledTimes(1));
    first.unmount();

    renderPage(client);
    // At once: the row and its job name, from the held answers.
    expect(screen.getByText('Account Executive')).toBeInTheDocument();
    await waitFor(() => expect(fns.listAshbyMappings).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(fns.listAshbyJobs).toHaveBeenCalledTimes(2));
    expect(fns.listAshbyWorkflows).toHaveBeenCalledTimes(2);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // Roles write nothing and were read under a minute ago: no second request.
    expect(fns.listRoles).toHaveBeenCalledTimes(1);
    // The shared roles key holds exactly what the API returned.
    expect(client.getQueryData(queryKeys.roles(P))).toEqual(ROLES);
  });

  it('still reads roles and jobs afresh when Add mapping opens', async () => {
    const client = newClient();
    renderPage(client);
    await screen.findByText('Account Executive');
    await waitFor(() => expect(fns.listRoles).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Add mapping' }));
    await waitFor(() => expect(fns.listRoles).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(fns.listAshbyJobs).toHaveBeenCalledTimes(2));
  });

  it('a pause marks the Ashby jobs filter list, the candidate lists and the Dashboard stale', async () => {
    const client = newClient();
    client.setQueryData(queryKeys.ashbyJobs(P), { jobs: [] });
    client.setQueryData(queryKeys.candidateList(P, null), []);
    client.setQueryData(queryKeys.dashboardSummary(P, 'legacy'), {});
    renderPage(client);
    await screen.findByText('Account Executive');
    await userEvent.click(screen.getAllByRole('button', { name: 'Pause' })[0]);
    await waitFor(() => expect(fns.pauseAshbyMapping).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fns.listAshbyMappings).toHaveBeenCalledTimes(2));
    for (const key of [queryKeys.ashbyJobs(P), queryKeys.candidateList(P, null), queryKeys.dashboardSummary(P, 'legacy')]) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }
    expect(areaKeys.dashboard(P)).toEqual(queryKeys.dashboardSummary(P, 'legacy').slice(0, 4));
  });
});

/**
 * Pull request 580 review M1: the roles list carries each role's mapping state (`has_ashby_mapping`,
 * `ashby_mapping_statuses`), read by the Candidates Active / Paused filter and the Dashboard's mapped-roles
 * dropdown. Every mapping write here marks it, and every read under it, stale.
 */
describe('Ashby Mission Control: a mapping write marks the roles list stale', () => {
  const ROLE_ID = ROLES[0].id;
  const PAUSED = { ...MAPPINGS.mappings[0], id: 'map_paused', externalJobId: 'job_3', status: 'paused', label: null };
  const JOBS_3 = {
    ok: true,
    truncated: false,
    jobs: [
      ...JOBS.jobs,
      { id: 'job_2', title: 'Support Lead', status: 'Open', openedAt: '2026-08-01T12:00:00Z' },
      { id: 'job_3', title: 'Paused Desk', status: 'Open', openedAt: '2026-07-15T12:00:00Z' },
    ],
  };

  beforeEach(() => {
    fns.listAshbyMappings.mockResolvedValue({ ok: true, mappings: [...MAPPINGS.mappings, PAUSED] });
    fns.listAshbyJobs.mockResolvedValue(JOBS_3);
    fns.createAshbyMapping.mockResolvedValue({ ok: true, id: 'm9', status: 'paused' });
    fns.archiveAshbyMapping.mockResolvedValue({ ok: true, already_archived: false });
  });

  /** The roles list (read by the page) and one role read under it (Session detail's role title). */
  function expectRolesStale(client: QueryClient) {
    expect(client.getQueryState(queryKeys.roles(P))?.isInvalidated).toBe(true);
    expect(client.getQueryState(sessionKeys.role(P, ROLE_ID))?.isInvalidated).toBe(true);
  }

  async function renderWithHeldRole(client: QueryClient) {
    client.setQueryData(sessionKeys.role(P, ROLE_ID), ROLES[0]);
    renderPage(client);
    await screen.findByText('Account Executive');
    await waitFor(() => expect(client.getQueryState(queryKeys.roles(P))?.status).toBe('success'));
    expect(client.getQueryState(queryKeys.roles(P))?.isInvalidated).toBe(false);
  }

  it('a pause', async () => {
    const client = newClient();
    await renderWithHeldRole(client);
    await userEvent.click(screen.getAllByRole('button', { name: 'Pause' })[0]);
    await waitFor(() => expect(fns.listAshbyMappings).toHaveBeenCalledTimes(2));
    expectRolesStale(client);
  });

  it('a pause that failed (it may have landed)', async () => {
    const { ApiError } = await import('../lib/api-client');
    fns.pauseAshbyMapping.mockRejectedValue(new ApiError('internal_error', 500));
    const client = newClient();
    await renderWithHeldRole(client);
    await userEvent.click(screen.getAllByRole('button', { name: 'Pause' })[0]);
    await waitFor(() => expect(fns.pauseAshbyMapping).toHaveBeenCalledTimes(1));
    await waitFor(() => expectRolesStale(client));
  });

  it('a mapping created from the Add mapping dialog', async () => {
    const client = newClient();
    await renderWithHeldRole(client);
    await userEvent.click(screen.getByRole('button', { name: 'Add mapping' }));
    const dialog = screen.getByRole('dialog', { name: 'Add job mapping' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Ashby job\b/ })).toBeEnabled());
    await userEvent.click(within(dialog).getByRole('button', { name: /^Ashby job\b/ }));
    await userEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /^Support Lead/ }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Role\b/ })).toBeEnabled());
    await userEvent.click(within(dialog).getByRole('button', { name: /^Role\b/ }));
    await userEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /^Sales Advisor/ }));
    // The dialog's open read the roles afresh: the list is not stale before the save.
    expect(client.getQueryState(queryKeys.roles(P))?.isInvalidated).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: /Save mapping/ }));
    await waitFor(() => expect(fns.createAshbyMapping).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expectRolesStale(client);
  });

  it('a mapping deleted', async () => {
    const client = newClient();
    await renderWithHeldRole(client);
    await screen.findByText('Paused Desk');
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Paused Desk' }));
    await userEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Delete' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this mapping?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete mapping' }));
    await waitFor(() => expect(fns.archiveAshbyMapping).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fns.listAshbyMappings).toHaveBeenCalledTimes(2));
    expectRolesStale(client);
  });
});
