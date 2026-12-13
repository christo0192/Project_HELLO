/**
 * M045 S14: the sidebar prefetch of the Dashboard, Business impact and Phone calendar. Each registers
 * its route's lazy chunk; the Dashboard and the Phone calendar warm only reads that write nothing
 * (route-registry.ts `PREFETCHABLE_READS`), under the pages' own keys, and only those the person would
 * make on the page; no audited or write-on-read read is ever warmed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeResponse } from '../../types';

const api = vi.hoisted(() => ({
  listCandidates: vi.fn(),
  getCandidatesSummary: vi.fn(),
  listNotificationIntents: vi.fn(),
  getScreeningFunnel: vi.fn(),
  listRoles: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  getPhoneCalendar: vi.fn(),
  getPhoneSlots: vi.fn(),
}));
vi.mock('../../api', () => ({ api, ApiError: class extends Error {} }));

import { createAppQueryClient } from './client';
import { queryKeys, queryPrefix } from './keys';
import { PREFETCHABLE_READS, routePrefetchFor } from './route-registry';
import { funnelQueryString, funnelWindow } from './dashboard';
// Each area's registration (route-prefetch.ts loads every module in ./routes/; a test file there would
// be loaded with them, so this one lives here).
import './routes/dashboard';
import './routes/impact';
import './routes/phone-calendar';

const ADMIN: MeResponse = { userId: 'u-admin', email: 'admin@example.com', role: 'admin', active: true };
const VIEWER: MeResponse = { userId: 'u-viewer', email: 'viewer@example.com', role: 'viewer', active: true };

let client = createAppQueryClient();

beforeEach(() => {
  vi.clearAllMocks();
  client = createAppQueryClient();
  api.listCandidates.mockResolvedValue([]);
  api.getCandidatesSummary.mockResolvedValue({ assessed_count: 0, average_score: null, recommendation_distribution: { advance: 0, hold: 0, reject: 0 } });
  api.listNotificationIntents.mockResolvedValue({ intents: [] });
  api.getScreeningFunnel.mockResolvedValue({ totals: {} });
  api.listRoles.mockResolvedValue([]);
  api.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
});
afterEach(() => client.clear());

async function warm(path: string, me: MeResponse | null) {
  const entry = routePrefetchFor(path);
  expect(entry, `${path} is registered`).toBeDefined();
  const prefix = queryPrefix(me?.userId ?? null, me?.role ?? null);
  await entry?.data?.({ client, prefix, me });
  return prefix;
}

describe('every route registers its own lazy chunk', () => {
  it.each(['/dashboard', '/impact', '/phone-calendar'])('%s', (path) => {
    expect(typeof routePrefetchFor(path)?.chunk).toBe('function');
    for (const read of routePrefetchFor(path)?.reads ?? []) expect(PREFETCHABLE_READS).toContain(read);
  });

  it('Business impact warms no data: its one read is audited', () => {
    expect(routePrefetchFor('/impact')?.data).toBeUndefined();
    expect(routePrefetchFor('/impact')?.reads).toBeUndefined();
  });
});

describe('the Dashboard', () => {
  it('warms an admin’s first reads under the page’s own keys, and never the phone schedule or the funnel', async () => {
    const prefix = await warm('/dashboard', ADMIN);
    for (const key of [
      queryKeys.dashboardSummary(prefix, 'legacy'),
      queryKeys.dashboardIntents(prefix),
      queryKeys.roles(prefix),
      queryKeys.ashbyJobs(prefix),
    ]) {
      expect(client.getQueryState(key)?.status, JSON.stringify(key)).toBe('success');
    }
    expect(api.getPhoneCalendar).not.toHaveBeenCalled();
    // The legacy whole list pages through the whole table (HEAVY_READS): never warmed.
    expect(api.listCandidates).not.toHaveBeenCalled();
    expect(client.getQueryState(queryKeys.candidateList(prefix, null))).toBeUndefined();
    expect(routePrefetchFor('/dashboard')?.reads).not.toContain('GET /api/candidates');
    // The funnel may refresh the roll-up's rows while answering (WRITE_ON_READ_READS): never warmed.
    expect(api.getScreeningFunnel).not.toHaveBeenCalled();
    expect(client.getQueryState(queryKeys.funnel(prefix, funnelQueryString(funnelWindow(30))))).toBeUndefined();
    expect(routePrefetchFor('/dashboard')?.reads).not.toContain('GET /api/funnel/summary');
  });

  it('warms no whole list and no legacy summary in server-list mode (its summary is never warmed)', async () => {
    await warm('/dashboard', { ...ADMIN, serverCandidateList: true });
    expect(api.listCandidates).not.toHaveBeenCalled();
    expect(api.getCandidatesSummary).not.toHaveBeenCalled();
    expect(api.listNotificationIntents).toHaveBeenCalledTimes(1);
  });

  it('warms no work queue and no scoreboard for a viewer', async () => {
    await warm('/dashboard', VIEWER);
    expect(api.getCandidatesSummary).toHaveBeenCalledTimes(1);
    for (const read of [api.listCandidates, api.listNotificationIntents, api.getScreeningFunnel, api.listRoles, api.listCandidateAshbyJobs]) {
      expect(read).not.toHaveBeenCalled();
    }
  });

  it('asks nothing again for an answer still fresh', async () => {
    await warm('/dashboard', ADMIN);
    await warm('/dashboard', ADMIN);
    expect(api.getCandidatesSummary).toHaveBeenCalledTimes(1);
    expect(api.listNotificationIntents).toHaveBeenCalledTimes(1);
  });

  it('warms nothing without a sign-in answer, or for a shared viewer', async () => {
    await warm('/dashboard', null);
    await warm('/dashboard', { ...VIEWER, principal: 'shared_viewer' });
    expect(api.getCandidatesSummary).not.toHaveBeenCalled();
  });
});

describe('the Phone calendar', () => {
  it('warms the Agent picker’s names for the roles that read the calendar, never the calendar or its slots', async () => {
    const prefix = await warm('/phone-calendar', ADMIN);
    expect(client.getQueryState(queryKeys.roles(prefix))?.status).toBe('success');
    expect(api.getPhoneCalendar).not.toHaveBeenCalled();
    expect(api.getPhoneSlots).not.toHaveBeenCalled();
  });

  it('warms nothing for a viewer, whose browser asks the phone page nothing', async () => {
    await warm('/phone-calendar', VIEWER);
    expect(api.listRoles).not.toHaveBeenCalled();
  });
});
