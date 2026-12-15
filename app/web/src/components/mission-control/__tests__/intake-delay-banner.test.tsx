/**
 * The intake-delay line on the Dashboard and Candidates pages (T8): shown to staff while the Ashby
 * sync needs attention, absent when it is OK, off or unreadable, and for anyone who may not read the
 * Ashby health (no request is made for them). Every value here is made up.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { AshbyMcHealthResponse, MeResponse } from '../../../types';

const getAshbyHealth = vi.fn();
vi.mock('../../../api', () => ({
  api: { getAshbyHealth: (...args: unknown[]) => getAshbyHealth(...args) },
}));
vi.mock('../../../lib/auth', async (importOriginal) =>
  (await import('../../../test/signed-in')).authModuleWith(await importOriginal()),
);

import { ADMIN, INTERVIEWER, SHARED_VIEWER, VIEWER, signedIn } from '../../../test/signed-in';
import { createAppQueryClient } from '../../../lib/query/client';
import { queryKeys, queryPrefix } from '../../../lib/query/keys';
import { ADMIN_READS } from '../../../lib/query/admin';
import { INTAKE_DELAY_FRESH_MS, INTAKE_DELAY_TEXT, IntakeDelayBanner } from '../IntakeDelayBanner';

const NOW = Date.parse('2026-12-15T16:40:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const OK: AshbyMcHealthResponse = {
  ok: true,
  status: 'healthy',
  reasons: [],
  backlogError: false,
  backlog: {
    reconcileNoProgressRuns: 0,
    reconcileLastSuccessAt: ago(2),
    reconcileBlockedCode: null,
    reconcileBlockedSince: null,
    reconcileNextRetryAt: null,
    reconcileStalledSince: null,
    reconcileStalledReason: null,
    reconcileSyncDegraded: false,
  },
  thresholds: { reconcileNoProgressRuns: 3 },
};

const degraded = (reasons: string[], backlog: Record<string, unknown> = {}): AshbyMcHealthResponse => ({
  ...OK,
  status: 'degraded',
  reasons,
  backlog: { ...OK.backlog, ...backlog },
});

function renderBanner(me: MeResponse | null, wrap?: (node: ReactNode) => ReactNode) {
  signedIn.me = me;
  const node = (
    <MemoryRouter>
      <IntakeDelayBanner />
    </MemoryRouter>
  );
  return render(<>{wrap ? wrap(node) : node}</>);
}

beforeEach(() => {
  getAshbyHealth.mockReset();
  signedIn.me = null;
});

describe('shown while the Ashby sync needs attention', () => {
  it.each<[string, AshbyMcHealthResponse]>([
    ['blocked', degraded(['reconciliation_blocked'], { reconcileBlockedCode: 'sync_token_expired', reconcileBlockedSince: ago(30) })],
    ['halted', degraded(['reconciliation_halted'], { reconcileStalledReason: 'halted', reconcileStalledSince: ago(60) })],
    ['not advancing', degraded(['reconciliation_not_advancing'], { reconcileNoProgressRuns: 5 })],
    ['stale', degraded(['reconciliation_stale'], { reconcileLastSuccessAt: ago(7 * 60 + 1) })],
    ['window large', degraded(['reconciliation_window_large'])],
  ])('%s: one neutral status line, no code and no candidate', async (_name, health) => {
    getAshbyHealth.mockResolvedValue(health);
    renderBanner(INTERVIEWER);
    const line = await screen.findByRole('status');
    expect(line).toHaveTextContent(`${INTAKE_DELAY_TEXT} Details are in Mission Control.`);
    expect(line.className).toContain('bg-surface-secondary');
    expect(line.className).not.toMatch(/animate|transition/);
    expect(line.textContent).not.toContain('sync_token_expired');
    // An interviewer cannot open Mission Control: the words are not a link for them.
    expect(screen.queryByRole('link')).toBeNull();
    expect(getAshbyHealth).toHaveBeenCalledTimes(1);
  });

  it('for an admin, Mission Control is a link to the page', async () => {
    getAshbyHealth.mockResolvedValue(degraded(['reconciliation_window_large']));
    renderBanner(ADMIN);
    expect(await screen.findByRole('link', { name: 'Mission Control' })).toHaveAttribute('href', '/mission-control');
  });

  it('has no axe violations', async () => {
    getAshbyHealth.mockResolvedValue(degraded(['reconciliation_stale']));
    const { container } = renderBanner(ADMIN);
    await screen.findByRole('status');
    await expect(container).toHaveNoViolations();
  });
});

describe('absent', () => {
  it.each<[string, unknown]>([
    ['the sync is OK', OK],
    ['the Ashby runtime is off', { ...OK, status: 'idle' }],
    ['the backlog could not be read', { ...OK, status: 'degraded', reasons: ['backlog_unavailable'], backlogError: true, backlog: null }],
    ['an error answer', { ok: false }],
    ['a reason unrelated to the sync', degraded(['dlq_non_empty'])],
  ])('when %s', async (_name, health) => {
    getAshbyHealth.mockResolvedValue(health);
    const { container } = renderBanner(ADMIN);
    await waitFor(() => expect(getAshbyHealth).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('when the read fails or is refused', async () => {
    getAshbyHealth.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    const { container } = renderBanner(INTERVIEWER);
    await waitFor(() => expect(getAshbyHealth).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it.each<[string, MeResponse | null]>([
    ['a viewer', VIEWER],
    ['a shared viewer', SHARED_VIEWER],
    ['a role not known yet', null],
  ])('for %s, and nothing is read', async (_name, me) => {
    getAshbyHealth.mockResolvedValue(degraded(['reconciliation_halted']));
    const { container } = renderBanner(me);
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    expect(getAshbyHealth).not.toHaveBeenCalled();
  });
});

describe('the read', () => {
  it("shares Mission Control's cache key and holds an answer for one minute", async () => {
    expect(INTAKE_DELAY_FRESH_MS).toBe(60_000);
    const client = createAppQueryClient();
    // What Mission Control's Ashby sync line left in the cache a moment ago.
    client.setQueryData(queryKeys.admin(queryPrefix(null, 'admin'), ADMIN_READS.ashbyHealth, ''), degraded(['reconciliation_window_large']));
    renderBanner(ADMIN, (node) => <QueryClientProvider client={client}>{node}</QueryClientProvider>);
    expect(await screen.findByRole('status')).toHaveTextContent(INTAKE_DELAY_TEXT);
    expect(getAshbyHealth).not.toHaveBeenCalled();
  });
});
