/**
 * The intake-delay line on the Dashboard and Candidates pages (T8): shown to staff while the Ashby
 * import is really delayed (blocked, halted, not advancing, stale), absent when it is OK, off,
 * unreadable or only re-reading a large window (Mission Control's line keeps that one), and for anyone
 * who may not read the Ashby health (no request is made for them). Screen readers hear it once per
 * change, not on every page visit. Every value here is made up.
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
import {
  INTAKE_DELAY_ADMIN_END,
  INTAKE_DELAY_FRESH_MS,
  INTAKE_DELAY_INTERVIEWER_END,
  INTAKE_DELAY_TEXT,
  IntakeDelayBanner,
  resetIntakeDelayAnnouncement,
} from '../IntakeDelayBanner';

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

const STALE = degraded(['reconciliation_stale'], { reconcileLastSuccessAt: ago(7 * 60 + 1) });
const ADMIN_WORDS = `${INTAKE_DELAY_TEXT} ${INTAKE_DELAY_ADMIN_END}`;
const INTERVIEWER_WORDS = `${INTAKE_DELAY_TEXT} ${INTAKE_DELAY_INTERVIEWER_END}`;

function renderBanner(me: MeResponse | null, wrap?: (node: ReactNode) => ReactNode) {
  signedIn.me = me;
  const node = (
    <MemoryRouter>
      <IntakeDelayBanner />
    </MemoryRouter>
  );
  return render(<>{wrap ? wrap(node) : node}</>);
}

/** The visible line (not a live region) and the hidden polite live region. */
const visibleLine = (container: HTMLElement) => container.querySelector('[data-intake-delay]');
const liveRegion = (container: HTMLElement) => container.querySelector('[data-intake-delay-live]');
const lineDrawn = (container: HTMLElement) => waitFor(() => expect(visibleLine(container)).toBeInTheDocument());

beforeEach(() => {
  getAshbyHealth.mockReset();
  signedIn.me = null;
  resetIntakeDelayAnnouncement();
});

describe('shown while the Ashby import is really delayed', () => {
  it.each<[string, AshbyMcHealthResponse]>([
    ['blocked', degraded(['reconciliation_blocked'], { reconcileBlockedCode: 'sync_token_expired', reconcileBlockedSince: ago(30) })],
    ['halted', degraded(['reconciliation_halted'], { reconcileStalledReason: 'halted', reconcileStalledSince: ago(60) })],
    ['not advancing', degraded(['reconciliation_not_advancing'], { reconcileNoProgressRuns: 5 })],
    ['stale', STALE],
    ['stale while the window is also large', degraded(['reconciliation_stale', 'reconciliation_window_large'])],
  ])('%s: one neutral line, no code and no candidate', async (_name, health) => {
    getAshbyHealth.mockResolvedValue(health);
    const { container } = renderBanner(INTERVIEWER);
    await lineDrawn(container);
    const line = visibleLine(container);
    expect(line).toHaveTextContent(INTERVIEWER_WORDS);
    const notice = line?.closest('div');
    expect(notice?.className).toContain('bg-surface-secondary');
    expect(notice?.className).not.toMatch(/animate|transition/);
    // The visible line is not a live region (it would be read out on every page visit).
    expect(notice).not.toHaveAttribute('role');
    expect(container.textContent).not.toContain('sync_token_expired');
    // An interviewer cannot open Mission Control: no link, and no "Details are in Mission Control".
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).not.toContain(INTAKE_DELAY_ADMIN_END);
    expect(getAshbyHealth).toHaveBeenCalledTimes(1);
  });

  it('for an admin, Mission Control is a link to the page', async () => {
    getAshbyHealth.mockResolvedValue(STALE);
    const { container } = renderBanner(ADMIN);
    expect(await screen.findByRole('link', { name: 'Mission Control' })).toHaveAttribute('href', '/mission-control');
    expect(visibleLine(container)).toHaveTextContent(ADMIN_WORDS);
  });

  it('has no axe violations', async () => {
    getAshbyHealth.mockResolvedValue(STALE);
    const { container } = renderBanner(ADMIN);
    await screen.findByRole('link', { name: 'Mission Control' });
    await expect(container).toHaveNoViolations();
  });
});

describe('screen readers hear it once per change, not on every page visit', () => {
  it('the first sighting is announced; a remount of the same delay is silent', async () => {
    getAshbyHealth.mockResolvedValue(STALE);
    const first = renderBanner(INTERVIEWER);
    await waitFor(() => expect(liveRegion(first.container)).toHaveTextContent(INTERVIEWER_WORDS));
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(liveRegion(first.container)).toHaveAttribute('role', 'status');
    expect(liveRegion(first.container)?.className).toContain('sr-only');
    first.unmount();

    // The next page visit: the line is drawn, the live region stays empty.
    const second = renderBanner(INTERVIEWER);
    await lineDrawn(second.container);
    await act(async () => {});
    expect(liveRegion(second.container)).toBeEmptyDOMElement();
  });

  it('after the delay clears, a new delay is announced again', async () => {
    getAshbyHealth.mockResolvedValue(STALE);
    const first = renderBanner(ADMIN);
    await waitFor(() => expect(liveRegion(first.container)).toHaveTextContent(ADMIN_WORDS));
    first.unmount();

    getAshbyHealth.mockResolvedValue(OK);
    const cleared = renderBanner(ADMIN);
    await waitFor(() => expect(getAshbyHealth).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(cleared.container).toBeEmptyDOMElement();
    cleared.unmount();

    getAshbyHealth.mockResolvedValue(STALE);
    const again = renderBanner(ADMIN);
    await waitFor(() => expect(liveRegion(again.container)).toHaveTextContent(ADMIN_WORDS));
  });
});

describe('absent', () => {
  it.each<[string, unknown]>([
    ['the sync is OK', OK],
    ['the sync only re-reads a large window (Mission Control says so; nothing is delayed)', degraded(['reconciliation_window_large'])],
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
  const key = () => queryKeys.admin(queryPrefix(null, 'admin'), ADMIN_READS.ashbyHealth, '');

  it("shares Mission Control's cache key and holds an answer for five minutes", async () => {
    expect(INTAKE_DELAY_FRESH_MS).toBe(5 * 60_000);
    const client = createAppQueryClient();
    // What Mission Control's Ashby sync line (or an earlier page) left in the cache four minutes ago.
    client.setQueryData(key(), STALE, { updatedAt: Date.now() - 4 * 60_000 });
    const { container } = renderBanner(ADMIN, (node) => <QueryClientProvider client={client}>{node}</QueryClientProvider>);
    await lineDrawn(container);
    expect(visibleLine(container)).toHaveTextContent(ADMIN_WORDS);
    await act(async () => {});
    expect(getAshbyHealth).not.toHaveBeenCalled();
  });

  it('reads again once the held answer is older than five minutes', async () => {
    getAshbyHealth.mockResolvedValue(OK);
    const client = createAppQueryClient();
    client.setQueryData(key(), STALE, { updatedAt: Date.now() - 5 * 60_000 - 1_000 });
    renderBanner(ADMIN, (node) => <QueryClientProvider client={client}>{node}</QueryClientProvider>);
    await waitFor(() => expect(getAshbyHealth).toHaveBeenCalledTimes(1));
  });
});
