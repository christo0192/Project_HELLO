/**
 * S9 (structured Lexy bots, web runtime): the R1 interviews list.
 *
 * Written by the independent test writer from design v3 (1.3 "an Interview column (bot name or Mock
 * call); for structured rows the verdict word, not the number" m15; 3.5 `bot_name` on queue rows;
 * 6.6 `cut_short`; 9.1 "interviews column; role-play pages unchanged"), without the builder's code.
 * The page is driven at the network boundary (the global fetch is the API, test/lexy-bots-harness.tsx).
 *
 *   - ROLE-PLAY UNCHANGED. A list of role-play rows renders the same text and makes the same request
 *     as today, with `/api/me` saying nothing about Lexy bots and with `lexy_bots: true`. The expected
 *     text and request were taken from this page before the change (2026-12-23).
 *   - STRUCTURED ROWS. The bot's name; the verdict word and never a number; Cut short as its own
 *     state with no verdict; a role-play row beside them keeps everything it says today.
 */
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── The page under test (exists today; S9 row) ──
import { R1InterviewsPage } from './R1InterviewsPage';
// ── Test harness ──
import { ADMIN_ME, installLexyApi, lexyAuth, ok, withFlag, type LexyApi, type MeWithFlag } from '../test/lexy-bots-harness';
import { BOT_NAME, VERDICT_WORDS, hoursAgo, leaks, pageText, textItems } from '../test/r1-structured-runtime';

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

let api: LexyApi;

type Json = Record<string, unknown>;

const attempt = (over: Json = {}): Json => ({
  session_id: 'session-1',
  attempt_number: 1,
  counted: true,
  outcome: 'complete',
  in_progress: false,
  session_status: 'completed',
  started_at: hoursAgo(3.5),
  ended_at: hoursAgo(3),
  consent_withdrawn: false,
  recording: { state: 'ready' },
  ...over,
});

/** A role-play row exactly as today's API sends it (no `bot_name`). */
const roleplayRow = (over: Json = {}): Json => ({
  id: 'round-roleplay-1',
  candidate_id: 'cand-1',
  candidate_name: 'Ava Example',
  status: 'completed',
  expires_at: '2099-01-01T11:00:00.000Z',
  attempts_allowed: 2,
  attempts_counted: 1,
  recommendation: 'hold',
  overall: 58,
  status_write: 'hold_flag',
  pending_reject_until: null,
  scores_withheld: false,
  is_staff_dry_run: false,
  created_at: '2026-11-01T11:00:00.000Z',
  attempts: [attempt()],
  result: { state: 'verdict', recommendation: 'hold', overall: 58, source: 'decided', has_warnings: false, qualifying_turns: 9, min_turns: 8 },
  ...over,
});

const secondRoleplayRow = (): Json =>
  roleplayRow({
    id: 'round-roleplay-2',
    candidate_id: 'cand-2',
    candidate_name: 'Bilal Rao',
    recommendation: 'reject',
    overall: 31,
    status_write: 'flag_off',
    created_at: '2026-11-03T11:00:00.000Z',
    attempts: [attempt({ session_id: 'session-2', ended_at: hoursAgo(26), started_at: hoursAgo(26.5) })],
    result: { state: 'verdict', recommendation: 'reject', overall: 31, source: 'decided', has_warnings: true, qualifying_turns: 9, min_turns: 8 },
  });

/** A structured row (3.5, 6.6): `bot_name`, and a result marked `structured`. */
const structuredRow = (over: Json = {}): Json =>
  roleplayRow({
    id: 'round-structured-1',
    candidate_id: 'cand-3',
    candidate_name: 'Chitra Menon',
    recommendation: 'hold',
    overall: 62,
    status_write: null,
    bot_name: BOT_NAME,
    attempts: [attempt({ session_id: 'session-3' })],
    result: { state: 'verdict', recommendation: 'hold', overall: 62, source: 'decided', has_warnings: false, qualifying_turns: null, min_turns: 8, structured: true },
    ...over,
  });

const cutShortRow = (): Json =>
  structuredRow({
    id: 'round-structured-2',
    candidate_id: 'cand-4',
    candidate_name: 'Dev Shah',
    recommendation: null,
    overall: null,
    attempts: [attempt({ session_id: 'session-4', outcome: 'candidate_left' })],
    result: { state: 'cut_short', recommendation: null, overall: null, source: null, has_warnings: false, qualifying_turns: null, min_turns: 8, structured: true },
  });

const answer = (rounds: Json[]): Json => ({
  view: 'to-review',
  sort: 'oldest',
  page: 1,
  page_size: 25,
  total: rounds.length,
  rounds,
  r1_deployed: true,
});

async function quiet() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function opened(rounds: Json[], me: MeWithFlag = withFlag(ADMIN_ME)) {
  lexyAuth.me = me;
  api.on('GET', '/api/interview-rounds', ok(answer(rounds)));
  render(
    <MemoryRouter initialEntries={['/interviews']}>
      <Routes>
        <Route path="/interviews" element={<R1InterviewsPage />} />
        <Route path="/interviews/:roundId" element={<p>The review</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('link', { name: String(rounds[0].candidate_name) });
  await quiet();
}

const rowOf = (name: string) => screen.getByRole('link', { name }).closest('tr') as HTMLElement;

const requests = () =>
  api.calls.map((c) => {
    const query = c.query.toString();
    return `${c.method} ${c.path}${query ? `?${query}` : ''}${c.body === null ? '' : ` ${JSON.stringify(c.body)}`}`;
  });

beforeEach(() => {
  vi.clearAllMocks();
  api = installLexyApi();
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Role-play: exactly as today
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The list's text for the two role-play rows, before the change (taken 2026-12-23 from this page). */
const ROLEPLAY_LIST_TEXT: readonly string[] = [
  'R1 interviews',
  'Meet bookings',
  '2',
  'interviews to review, oldest first',
  'To review',
  'In progress',
  'Reviewed',
  'All',
  'Oldest first',
  'Newest first',
  'Find a candidate by name',
  'R1 interviews',
  'Candidate',
  'AI recommendation',
  'Status',
  'Attempts',
  'Recording',
  'Sent',
  'Ava Example',
  'Completed',
  '· 1 of 2 attempts used',
  '· Recording:',
  'Ready',
  'Borderline',
  '58',
  'Completed',
  '1 of 2 attempts used',
  'Recording:',
  'Ready',
  '1 Nov 2026',
  'Ended',
  '3 hours ago',
  'Bilal Rao',
  'Completed',
  '· 1 of 2 attempts used',
  '· Recording:',
  'Ready',
  'Reject',
  '31',
  'With warnings',
  'Completed',
  '1 of 2 attempts used',
  'Recording:',
  'Ready',
  '3 Nov 2026',
  'Ended',
  'yesterday',
  'Showing',
  '1',
  '–',
  '2',
  'of',
  '2',
  'interviews',
  '1',
  '/',
  '1',
  'Show staff dry runs',
];

/** The list's requests before the change. */
const ROLEPLAY_LIST_REQUESTS: readonly string[] = [
  'GET /api/interview-rounds?view=to-review&sort=oldest&page=1',
];

describe('a list of role-play rounds reads and asks exactly as today', () => {
  it.each([
    ['with no Lexy bots flag', ADMIN_ME],
    ['with the Lexy bots flag off', withFlag(ADMIN_ME, false)],
    ['with the Lexy bots flag on', withFlag(ADMIN_ME)],
  ])('renders the same text and makes the same request %s', async (_when, me) => {
    await opened([roleplayRow(), secondRoleplayRow()], me);
    expect(textItems()).toEqual(ROLEPLAY_LIST_TEXT);
    expect(requests()).toEqual(ROLEPLAY_LIST_REQUESTS);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Structured rows
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('a structured row', () => {
  it('names the bot it ran on', async () => {
    await opened([structuredRow(), roleplayRow()]);
    expect(rowOf('Chitra Menon')).toHaveTextContent(BOT_NAME);
  });

  it('shows the verdict word and never the number', async () => {
    await opened([structuredRow(), roleplayRow()]);
    const row = rowOf('Chitra Menon');
    expect(pageText(row)).toMatch(/\bBorderline\b/);
    expect(pageText(row)).not.toMatch(/\b62\b/);
  });

  it('shows the verdict word when there is no overall number at all', async () => {
    await opened([structuredRow({ overall: null, result: { state: 'verdict', recommendation: 'hold', overall: null, source: 'decided', has_warnings: false, qualifying_turns: null, min_turns: 8, structured: true } })]);
    const row = rowOf('Chitra Menon');
    expect(pageText(row)).toMatch(/\bBorderline\b/);
    expect(row).not.toHaveTextContent(/Not scored/);
    expect(pageText(row)).not.toMatch(/\bnull\b|NaN|undefined/);
  });

  it('says a cut-short interview was cut short, with no verdict', async () => {
    await opened([cutShortRow(), roleplayRow()]);
    const row = rowOf('Dev Shah');
    expect(row).toHaveTextContent(/cut short/i);
    expect(pageText(row)).not.toMatch(VERDICT_WORDS);
    expect(row).not.toHaveTextContent(/Not scored/);
  });

  it('never prints a code or an internal word', async () => {
    await opened([structuredRow(), cutShortRow(), roleplayRow()]);
    expect(leaks(pageText(document.body))).toEqual([]);
    expect(pageText(document.body)).not.toMatch(/\bcut_short\b|\bstructured\b: true|bot_name/);
  });

  it('leaves a role-play row beside it saying everything it says today, and no bot name', async () => {
    await opened([structuredRow(), cutShortRow(), roleplayRow()]);
    const row = rowOf('Ava Example');
    for (const part of ['Borderline', '58', 'Completed', '1 of 2 attempts used', 'Ready']) expect(row, part).toHaveTextContent(part);
    expect(row).not.toHaveTextContent(BOT_NAME);
    expect(row).not.toHaveTextContent(/cut short/i);
  });

  it('keeps the AI recommendation column and asks only for the list', async () => {
    await opened([structuredRow(), roleplayRow()]);
    expect(screen.getByRole('columnheader', { name: 'AI recommendation' })).toBeInTheDocument();
    expect(api.calls.map((c) => c.path)).toEqual(['/api/interview-rounds']);
  });
});
