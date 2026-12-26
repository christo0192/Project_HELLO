/**
 * The intake-delay line on the Dashboard and Candidates pages (T8): shown to staff while the API says the
 * Ashby import is delayed (what counts as a delay is the API's rule, tested there), absent otherwise and
 * for anyone who may not ask (no request is made for them). Screen readers hear it once per change, not on
 * every page visit.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { MeResponse } from '../../../types';

const getAshbyIntake = vi.fn();
vi.mock('../../../api', () => ({
  api: { getAshbyIntake: (...args: unknown[]) => getAshbyIntake(...args) },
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

const DELAYED = { ok: true, delayed: true };
const FINE = { ok: true, delayed: false };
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
  getAshbyIntake.mockReset();
  signedIn.me = null;
  resetIntakeDelayAnnouncement();
});

describe('shown while the Ashby import is really delayed', () => {
  it('one neutral line, no code and no candidate', async () => {
    getAshbyIntake.mockResolvedValue(DELAYED);
    const { container } = renderBanner(INTERVIEWER);
    await lineDrawn(container);
    const line = visibleLine(container);
    expect(line).toHaveTextContent(INTERVIEWER_WORDS);
    const notice = line?.closest('div');
    expect(notice?.className).toContain('bg-surface-secondary');
    expect(notice?.className).not.toMatch(/animate|transition/);
    // The visible line is not a live region (it would be read out on every page visit).
    expect(notice).not.toHaveAttribute('role');
    // An interviewer cannot open Mission Control: no link, and no "Details are in Mission Control".
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).not.toContain(INTAKE_DELAY_ADMIN_END);
    expect(getAshbyIntake).toHaveBeenCalledTimes(1);
  });

  it('for an admin, Mission Control is a link to the page', async () => {
    getAshbyIntake.mockResolvedValue(DELAYED);
    const { container } = renderBanner(ADMIN);
    expect(await screen.findByRole('link', { name: 'Mission Control' })).toHaveAttribute('href', '/mission-control');
    expect(visibleLine(container)).toHaveTextContent(ADMIN_WORDS);
  });

  it('has no axe violations', async () => {
    getAshbyIntake.mockResolvedValue(DELAYED);
    const { container } = renderBanner(ADMIN);
    await screen.findByRole('link', { name: 'Mission Control' });
    await expect(container).toHaveNoViolations();
  });
});

describe('screen readers hear it once per change, not on every page visit', () => {
  it('the first sighting is announced; a remount of the same delay is silent', async () => {
    getAshbyIntake.mockResolvedValue(DELAYED);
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
    getAshbyIntake.mockResolvedValue(DELAYED);
    const first = renderBanner(ADMIN);
    await waitFor(() => expect(liveRegion(first.container)).toHaveTextContent(ADMIN_WORDS));
    first.unmount();

    getAshbyIntake.mockResolvedValue(FINE);
    const cleared = renderBanner(ADMIN);
    await waitFor(() => expect(getAshbyIntake).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(cleared.container).toBeEmptyDOMElement();
    cleared.unmount();

    getAshbyIntake.mockResolvedValue(DELAYED);
    const again = renderBanner(ADMIN);
    await waitFor(() => expect(liveRegion(again.container)).toHaveTextContent(ADMIN_WORDS));
  });
});

describe('absent', () => {
  it.each<[string, unknown]>([
    ['the import is not delayed', FINE],
    ['an error answer', { ok: false }],
    ['an answer of another shape', { ok: true, delayed: 'yes' }],
  ])('when %s', async (_name, answer) => {
    getAshbyIntake.mockResolvedValue(answer);
    const { container } = renderBanner(ADMIN);
    await waitFor(() => expect(getAshbyIntake).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('when the read fails or is refused', async () => {
    getAshbyIntake.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    const { container } = renderBanner(INTERVIEWER);
    await waitFor(() => expect(getAshbyIntake).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it.each<[string, MeResponse | null]>([
    ['a viewer', VIEWER],
    ['a shared viewer', SHARED_VIEWER],
    ['a role not known yet', null],
  ])('for %s, and nothing is read', async (_name, me) => {
    getAshbyIntake.mockResolvedValue(DELAYED);
    const { container } = renderBanner(me);
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    expect(getAshbyIntake).not.toHaveBeenCalled();
  });
});

describe('the read', () => {
  const key = () => queryKeys.admin(queryPrefix(null, 'admin'), ADMIN_READS.ashbyIntake, '');

  it('holds an answer for five minutes, across pages', async () => {
    expect(INTAKE_DELAY_FRESH_MS).toBe(5 * 60_000);
    const client = createAppQueryClient();
    // What an earlier page left in the cache four minutes ago.
    client.setQueryData(key(), DELAYED, { updatedAt: Date.now() - 4 * 60_000 });
    const { container } = renderBanner(ADMIN, (node) => <QueryClientProvider client={client}>{node}</QueryClientProvider>);
    await lineDrawn(container);
    expect(visibleLine(container)).toHaveTextContent(ADMIN_WORDS);
    await act(async () => {});
    expect(getAshbyIntake).not.toHaveBeenCalled();
  });

  it('reads again once the held answer is older than five minutes', async () => {
    getAshbyIntake.mockResolvedValue(FINE);
    const client = createAppQueryClient();
    client.setQueryData(key(), DELAYED, { updatedAt: Date.now() - 5 * 60_000 - 1_000 });
    renderBanner(ADMIN, (node) => <QueryClientProvider client={client}>{node}</QueryClientProvider>);
    await waitFor(() => expect(getAshbyIntake).toHaveBeenCalledTimes(1));
  });
});
