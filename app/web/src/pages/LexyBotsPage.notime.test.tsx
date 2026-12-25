/**
 * No time pressure (rulings-notime R2.1, R3.1; ux-refinements U1): the bot list row says the estimate
 * alone, "About N min". No "of 30 min", no "over the limit", and no maximum length anywhere, whatever
 * `max_minutes` the server still sends (it is retired in place at 30; a development bot may hold 20).
 *
 * Written from the rulings and the refinements, not from the builder's code; the network is the fake
 * API of test/lexy-bots-harness.tsx.
 */
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LexyBotsPage } from './LexyBotsPage';
import { INTERVIEWER_ME, botRow, installLexyApi, lexyAuth, listBody, ok, withFlag, type LexyApi } from '../test/lexy-bots-harness';

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

const LIVE = botRow({ id: 'b-live', name: 'Applied AI screen', status: 'live', maxMinutes: 30, jobCount: 2, estimate: 1620 });
const LONG = botRow({ id: 'b-long', name: 'Data screen', status: 'draft', maxMinutes: 30, jobCount: 0, estimate: 2160 });
const OLD20 = botRow({ id: 'b-twenty', name: 'Support screen', status: 'draft', maxMinutes: 20, jobCount: 0, estimate: 900 });
const HUGE = botRow({ id: 'b-huge', name: 'Platform screen', status: 'draft', maxMinutes: 30, jobCount: 0, estimate: 4200 });
const UNKNOWN = { ...botRow({ id: 'b-unknown', name: 'Blank screen', status: 'draft', maxMinutes: 30 }), estimate_seconds: null, over_limit: false };

let api: LexyApi;

function renderList() {
  return render(
    <MemoryRouter initialEntries={['/roles/lexy']}>
      <Routes>
        <Route path="/roles/lexy" element={<LexyBotsPage />} />
        <Route path="/roles/lexy/:botId" element={<p>Editor page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

/** The row (list item or table row) that holds `text`. */
function rowOf(text: string): HTMLElement {
  const hit = screen.getAllByText(text)[0];
  const row = hit.closest('li, tr, [role="row"], [role="listitem"], article');
  if (!row) throw new Error(`no row around ${text}`);
  return row as HTMLElement;
}

const rowText = (name: string) => (rowOf(name).textContent ?? '').replace(/\s+/g, ' ');

beforeEach(() => {
  vi.clearAllMocks();
  lexyAuth.me = withFlag(INTERVIEWER_ME);
  api = installLexyApi();
  // The API sends `estimate_seconds: null` when it has none; the harness row type says number.
  api.on('GET', '/api/r1-bots', ok(listBody([LIVE, LONG, OLD20, HUGE, UNKNOWN as unknown as typeof LIVE])));
});

describe('U1: the list row says the estimate alone', () => {
  it('"About 27 min", not "of 30 min"', async () => {
    renderList();
    await screen.findByText('Applied AI screen');
    const text = rowText('Applied AI screen');
    expect(text).toMatch(/About 27 min/);
    expect(text).not.toMatch(/of \d+ min/);
  });

  it('a bot over the old 30 minutes is not "over the limit"', async () => {
    renderList();
    await screen.findByText('Data screen');
    const text = rowText('Data screen');
    expect(text).toMatch(/About 36 min/);
    expect(text).not.toMatch(/over the limit/i);
    expect(text).not.toMatch(/of \d+ min/);
  });

  it('a bot the server still holds at 20 minutes shows only its estimate', async () => {
    renderList();
    await screen.findByText('Support screen');
    const text = rowText('Support screen');
    expect(text).toMatch(/About 15 min/);
    expect(text).not.toMatch(/of 20 min|20-minute/);
  });

  it('a bot over 60 minutes shows its estimate, with no maximum', async () => {
    renderList();
    await screen.findByText('Platform screen');
    const text = rowText('Platform screen');
    expect(text).toMatch(/About 70 min/);
    expect(text).not.toMatch(/of \d+ min|over the limit/i);
  });

  it('a bot with no estimate never shows the retired maximum ("Up to 30 min")', async () => {
    renderList();
    await screen.findByText('Blank screen');
    const text = rowText('Blank screen');
    expect(text).not.toMatch(/Up to \d+ min/);
    expect(text).not.toMatch(/\b30 min\b/);
  });
});
