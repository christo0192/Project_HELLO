/**
 * M045 S14 (design 4c): the sidebar's prefetch wiring — a link warms its route after 100 ms of hover,
 * and the Candidates entry warms the roles, the Ashby jobs and (legacy list only) the whole list, never
 * the server list's write-on-read reads.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NavLinkItem } from '../../components/navigation/NavLinkItem';
import { PREFETCH_DELAY_MS, resetPrefetchGuardForTests } from './intent';
import { createAppQueryClient } from './client';
import { queryKeys, queryPrefix } from './keys';

const mockApi = vi.hoisted(() => ({
  listRoles: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  listCandidates: vi.fn(),
}));
vi.mock('../../api', () => ({ api: mockApi }));

beforeEach(() => {
  resetPrefetchGuardForTests();
  mockApi.listRoles.mockResolvedValue([]);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.listCandidates.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('a sidebar link', () => {
  it('warms its route after 100 ms of hover, and does nothing without an entry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onIntent = vi.fn();
    render(
      <MemoryRouter>
        <NavLinkItem to="/candidates" label="Candidates" icon={null} onIntent={onIntent} />
        <NavLinkItem to="/roles" label="Agents" icon={null} />
      </MemoryRouter>,
    );
    fireEvent.pointerEnter(screen.getByRole('link', { name: 'Candidates' }), { pointerType: 'mouse' });
    fireEvent.pointerEnter(screen.getByRole('link', { name: 'Agents' }), { pointerType: 'mouse' });
    await act(async () => {
      vi.advanceTimersByTime(PREFETCH_DELAY_MS);
    });
    expect(onIntent).toHaveBeenCalledTimes(1);
  });
});

describe('the Candidates entry', () => {
  const me = { userId: 'u1', email: null, role: 'admin' as const, active: true };
  const prefix = queryPrefix('u1', 'admin');

  it('warms the roles, the jobs and the whole legacy list', async () => {
    const { routePrefetchTask } = await import('./route-prefetch');
    const client = createAppQueryClient();
    await routePrefetchTask('/candidates', { client, prefix, me })?.();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
    expect(mockApi.listCandidateAshbyJobs).toHaveBeenCalledTimes(1);
    expect(mockApi.listCandidates).toHaveBeenCalledWith(undefined);
    expect(client.getQueryData(queryKeys.candidateList(prefix, null))).toEqual([]);
    // Fresh now: a second warm reads nothing.
    await routePrefetchTask('/candidates', { client, prefix, me })?.();
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('on the server list reads no list at all (its reads may refresh rows while answering)', async () => {
    const { routePrefetchTask } = await import('./route-prefetch');
    const client = createAppQueryClient();
    await routePrefetchTask('/candidates', { client, prefix, me: { ...me, serverCandidateList: true } })?.();
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
    expect(mockApi.listRoles).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('warms nothing without a signed-in answer', async () => {
    const { routePrefetchTask } = await import('./route-prefetch');
    const client = createAppQueryClient();
    await routePrefetchTask('/candidates', { client, prefix, me: null })?.();
    expect(mockApi.listRoles).not.toHaveBeenCalled();
    client.clear();
  });
});
