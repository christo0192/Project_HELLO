/**
 * M045 S14: Business impact on the browser data cache. The summary writes an audit row when read
 * (GET /api/impact/summary): it is read once on every visit, for every window and job, never on focus;
 * a revisit paints the held answer for the same weeks and job at once while that read runs. Retry still
 * forgets the answer and shows the loading state.
 */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClientProvider, focusManager } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubMatchMedia } from '../components/design/__tests__/helpers';
import { candidatesPage, impactSummary } from '../components/impact/__tests__/impactFixture';
import { ApiError } from '../lib/api-client';

const fetchSummary = vi.hoisted(() => vi.fn());
const fetchCandidates = vi.hoisted(() => vi.fn());

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return { api: {}, ApiError: actual.ApiError };
});
vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);
vi.mock('../lib/impact', async () => {
  const actual = await vi.importActual<typeof import('../lib/impact')>('../lib/impact');
  return {
    ...actual,
    fetchImpactSummary: (...args: unknown[]) => fetchSummary(...args),
    fetchImpactCandidates: (...args: unknown[]) => fetchCandidates(...args),
  };
});

import { BusinessImpactPage } from './BusinessImpactPage';
import { signedIn } from '../test/signed-in';
import { createAppQueryClient } from '../lib/query/client';

let client: QueryClient;

function renderPage(path = '/impact') {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/impact" element={<BusinessImpactPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-16T06:30:00.000Z'));
  stubMatchMedia(false, '(max-width: 639px)');
  client = createAppQueryClient();
  signedIn.me = { userId: 'u-1', email: 'reader@example.com', role: 'admin', active: true };
  fetchSummary.mockResolvedValue(impactSummary());
  fetchCandidates.mockResolvedValue(candidatesPage());
});

afterEach(() => {
  client.clear();
  vi.useRealTimers();
  act(() => focusManager.setFocused(undefined));
});

describe('a revisit', () => {
  it('paints the held answer at once and reads the audited summary once more, with the abort signal', async () => {
    const first = renderPage();
    await screen.findByRole('heading', { name: 'The pipeline' });
    expect(fetchSummary).toHaveBeenCalledTimes(1);
    expect(fetchSummary.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
    first.unmount();

    renderPage();
    expect(screen.getByRole('heading', { name: 'The pipeline' })).toBeInTheDocument();
    expect(screen.queryByText('Loading business impact…')).not.toBeInTheDocument();
    await settle();
    expect(fetchSummary).toHaveBeenCalledTimes(2);
  });

  it('for other weeks shows the loading state, as before', async () => {
    const first = renderPage();
    await screen.findByRole('heading', { name: 'The pipeline' });
    first.unmount();
    fetchSummary.mockReturnValue(new Promise(() => {}));
    renderPage('/impact?weeks=4');
    expect(screen.getByText('Loading business impact…')).toBeInTheDocument();
  });
});

describe('never on focus', () => {
  it('reads nothing when the tab comes back', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'The pipeline' });
    await settle();
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(fetchSummary).toHaveBeenCalledTimes(1);
  });
});

describe('Retry', () => {
  it('forgets the failure and shows the loading state while it reads again', async () => {
    fetchSummary.mockRejectedValueOnce(new ApiError('impact_unavailable', 503, 'impact_unavailable'));
    renderPage();
    const alert = await screen.findByRole('alert');
    fetchSummary.mockReturnValue(new Promise(() => {}));
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Loading business impact…')).toBeInTheDocument();
    expect(fetchSummary).toHaveBeenCalledTimes(2);
  });
});
