/**
 * S9 (structured Lexy bots, web runtime): the dashboard send (the "Send R1" control).
 *
 * Written by the independent test writer from design v3 (3.2 `GET /api/r1-bots/suggest`, 3.6 "an
 * Interview select, default from /suggest; a structured choice sends r1_bot_id, the mock call calls
 * today's path", 7.3 "an Interview select when the API offers it", 8.1 "off: the field is ignored"),
 * the API contract (send body `r1_bot_id`; 409 `bot_not_found`, `bot_archived`, `bot_not_live`;
 * `R1BotSuggestResponse`; `R1BotListResponse`) and the S9 row, without the builder's code.
 *
 * The control is rendered with today's props: it is the only file of the card S9 owns, so whatever
 * it needs to offer the select it finds itself (the signed-in `/api/me` and the API). The network is
 * the fetch router of test/lexy-bots-harness.tsx; requests are compared at that boundary.
 *
 *   - FLAG OFF (`/api/me` without `lexy_bots`, or false): the control, its text and its one request
 *     are exactly today's, and nothing about Lexy bots is asked.
 *   - FLAG ON, NOTHING OFFERED (interviews switched off, no live bot, or the bot routes refusing):
 *     the same control and the same send body as today.
 *   - FLAG ON WITH LIVE BOTS: an "Interview" select offers the mock call and the live structured
 *     bots (never a draft or an archived one), preselects the API's suggestion, sends `r1_bot_id`
 *     only when a bot is chosen, and says each refusal as a sentence.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── The control under test (exists today; design 3.6, 7.3) ──
import { SendR1Controls } from '../SendR1Controls';
// ── Today's generic refusal sentence, to tell a specific one from it ──
import { r1ErrorMessage } from '../../../lib/r1';
// ── Test harness ──
import {
  INTERVIEWER_ME,
  accessibleName,
  allByRoles,
  botRow,
  created,
  fail,
  installLexyApi,
  lexyAuth,
  namelessControls,
  ok,
  pick,
  withFlag,
  type LexyApi,
  type MeWithFlag,
} from '../../../test/lexy-bots-harness';
import { CANDIDATE_ID, textItems } from '../../../test/r1-structured-runtime';

vi.mock('../../../lib/auth', async (importOriginal) =>
  (await import('../../../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

let api: LexyApi;

const LIVE_A = { id: '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a', name: 'Applied AI screen' };
const LIVE_B = { id: '7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b', name: 'Support lead screen' };
const DRAFT = { id: '7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c', name: 'Data engineer draft' };
const ARCHIVED = { id: '7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d', name: 'Old support screen' };
const UNLISTED = { id: '7e7e7e7e-7e7e-4e7e-8e7e-7e7e7e7e7e7e', name: 'Hiring team screen' };

const SENT = { id: 'round-new', status: 'invited', expires_at: '2027-01-10T11:00:00.000Z', join_url: 'https://app.example.com/candidate/r1#token' };

const row = (b: { id: string; name: string }, status: 'draft' | 'live' | 'archived') => botRow({ id: b.id, name: b.name, status, latestVersion: status === 'draft' ? null : 2 });

/** `GET /api/r1-bots`: what the caller may see (archived only with `archived=1`). */
function serveBots(bots: ReturnType<typeof botRow>[]) {
  api.on('GET', '/api/r1-bots', (call) =>
    ok({
      bots: call.query.get('archived') === '1' ? bots : bots.filter((b) => b.status !== 'archived'),
      roleplay: { name: 'Mock call role-play', built_in: true },
      small_talk_on: null,
    }),
  );
}

function serveSuggest(bot: { id: string; name: string } | null, reason: string) {
  api.on('GET', '/api/r1-bots/suggest', ok({ bot: bot ? { ...bot, version: 2 } : null, reason }));
}

function serveSend(reply = created(SENT)) {
  api.on('POST', '/api/candidates/:id/interview-rounds', reply);
}

async function quiet() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const props = () => ({
  onIssued: vi.fn(),
  onSent: vi.fn(),
  onAvailabilityRefused: vi.fn(),
  onMessage: vi.fn(),
});

async function opened(me: MeWithFlag) {
  lexyAuth.me = me;
  const handlers = props();
  render(
    <MemoryRouter>
      <SendR1Controls
        candidateId={CANDIDATE_ID}
        candidateName="Ava Example"
        availability="ready"
        holdMinutes={45}
        isAdmin={false}
        {...handlers}
      />
    </MemoryRouter>,
  );
  await quiet();
  return handlers;
}

const sendButton = () => screen.getByRole('button', { name: 'Send R1' });

async function openConfirm() {
  await userEvent.click(sendButton());
  await quiet();
}

async function createLink() {
  await userEvent.click(screen.getByRole('checkbox', { name: /located in India/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Create link' }));
  await quiet();
}

const sends = () => api.callsTo('POST', `/api/candidates/${CANDIDATE_ID}/interview-rounds`);
const lexyReads = () => api.calls.filter((c) => c.path.startsWith('/api/r1-bots'));
const INTERVIEW = /^Interview\b/;

/** Every "Interview" control on screen (a select, a radio group, a segmented group or a menu button). */
function interviewControls(): HTMLElement[] {
  return [
    ...allByRoles(['combobox', 'radiogroup', 'listbox'], INTERVIEW),
    ...allByRoles(['group'], INTERVIEW).filter((g) => within(g).queryAllByRole('button').length + within(g).queryAllByRole('radio').length > 0),
    ...allByRoles(['button'], INTERVIEW),
  ];
}

/** The choices the Interview control offers. */
async function choices(): Promise<string[]> {
  const group = allByRoles(['radiogroup'], INTERVIEW)[0];
  if (group) return within(group).getAllByRole('radio').map((r) => accessibleName(r));
  const select = allByRoles(['combobox'], INTERVIEW)[0];
  if (select instanceof HTMLSelectElement) return Array.from(select.options).map((o) => o.text.trim());
  const pressed = allByRoles(['group'], INTERVIEW)[0];
  if (pressed) return within(pressed).getAllByRole('button').map((b) => accessibleName(b));
  const trigger = allByRoles(['button', 'combobox'], INTERVIEW)[0];
  if (!trigger) throw new Error('no Interview control');
  await userEvent.click(trigger);
  const list = await screen.findByRole('listbox');
  const names = within(list).getAllByRole('option').map((o) => (o.textContent ?? '').trim());
  await userEvent.keyboard('{Escape}');
  return names;
}

/** The choice the Interview control holds now. */
function chosen(): string {
  const group = allByRoles(['radiogroup'], INTERVIEW)[0];
  if (group) {
    const radio = within(group).getAllByRole('radio').find((r) => (r as HTMLInputElement).checked || r.getAttribute('aria-checked') === 'true');
    return radio ? accessibleName(radio) : '';
  }
  const select = allByRoles(['combobox'], INTERVIEW)[0];
  if (select instanceof HTMLSelectElement) return select.selectedOptions[0]?.text.trim() ?? '';
  const pressed = allByRoles(['group'], INTERVIEW)[0];
  if (pressed) {
    const on = within(pressed).getAllByRole('button').find((b) => b.getAttribute('aria-pressed') === 'true');
    return on ? accessibleName(on) : '';
  }
  const trigger = allByRoles(['button', 'combobox'], INTERVIEW)[0];
  return trigger ? (trigger.textContent ?? '').trim() : '';
}

beforeEach(() => {
  vi.clearAllMocks();
  api = installLexyApi();
  serveSend();
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Today's control
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The control's text before the confirmation opens, before the change (taken 2026-12-23). */
const TODAY_CLOSED_TEXT: readonly string[] = ['Send R1'];
/** The control's text with the confirmation open, before the change. */
const TODAY_OPEN_TEXT: readonly string[] = [
  'Send R1',
  'Send R1 to',
  'Ava Example',
  'This creates a one-time link to the Sales Program Advisor role-play. The link is shown once, is valid for',
  '72',
  'hours and allows one retake. Sending reserves',
  '45',
  'minutes of this month’s R1 allowance.',
  'I confirm this candidate is located in India.',
  'Create link',
  'Cancel',
];

async function expectTodaysControl() {
  const closed = textItems();
  await openConfirm();
  const open = textItems();
  expect(closed).toEqual(TODAY_CLOSED_TEXT);
  expect(open).toEqual(TODAY_OPEN_TEXT);
  expect(interviewControls()).toEqual([]);
  await createLink();
  expect(sends()).toHaveLength(1);
  expect(sends()[0].body).toEqual({ india_location_attested: true });
}

describe('without the Lexy bots flag the control is exactly today’s', () => {
  it.each([
    ['no flag', INTERVIEWER_ME],
    ['the flag off', withFlag(INTERVIEWER_ME, false)],
  ])('renders today’s text, sends today’s body and asks nothing else (%s)', async (_when, me) => {
    serveBots([row(LIVE_A, 'live')]);
    serveSuggest(LIVE_A, 'job_bot');
    await opened(me);
    await expectTodaysControl();
    expect(lexyReads()).toEqual([]);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /api/candidates/${CANDIDATE_ID}/interview-rounds`]);
  });
});

describe('with the flag on and nothing to offer, the control is today’s', () => {
  it('while structured interviews are switched off (the API ignores a bot)', async () => {
    serveBots([row(LIVE_A, 'live')]);
    serveSuggest(null, 'structured_off');
    await opened(withFlag(INTERVIEWER_ME));
    await expectTodaysControl();
  });

  it('when no bot is live', async () => {
    serveBots([row(DRAFT, 'draft')]);
    serveSuggest(null, 'no_ashby_job');
    await opened(withFlag(INTERVIEWER_ME));
    await expectTodaysControl();
  });

  it('when the bot routes refuse (the builder is off on this API)', async () => {
    api.on('GET', '/api/r1-bots', fail(404, { error: 'not_enabled' }));
    api.on('GET', '/api/r1-bots/suggest', fail(404, { error: 'not_enabled' }));
    await opened(withFlag(INTERVIEWER_ME));
    await expectTodaysControl();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The Interview select
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('with the flag on and live bots, the Interview select', () => {
  beforeEach(() => {
    serveBots([row(LIVE_A, 'live'), row(DRAFT, 'draft'), row(ARCHIVED, 'archived'), row(LIVE_B, 'live')]);
  });

  it('offers the mock call and the live structured bots, and nothing else', async () => {
    serveSuggest(LIVE_A, 'job_bot');
    await opened(withFlag(INTERVIEWER_ME));
    await openConfirm();
    expect(interviewControls().length).toBeGreaterThan(0);
    const offered = await choices();
    expect(offered.some((c) => /^Mock call/i.test(c)), `mock call among ${offered.join(', ')}`).toBe(true);
    expect(offered.some((c) => c.startsWith(LIVE_A.name))).toBe(true);
    expect(offered.some((c) => c.startsWith(LIVE_B.name))).toBe(true);
    expect(offered.some((c) => c.includes(DRAFT.name))).toBe(false);
    expect(offered.some((c) => c.includes(ARCHIVED.name))).toBe(false);
    expect(api.callsTo('GET', '/api/r1-bots/suggest')[0]?.query.get('candidate_id')).toBe(CANDIDATE_ID);
  });

  it('preselects the bot the API suggests, and sends it', async () => {
    serveSuggest(LIVE_A, 'job_bot');
    await opened(withFlag(INTERVIEWER_ME));
    await openConfirm();
    await waitFor(() => expect(chosen()).toContain(LIVE_A.name));
    await createLink();
    expect(sends()).toHaveLength(1);
    expect(sends()[0].body).toEqual({ india_location_attested: true, r1_bot_id: LIVE_A.id });
  });

  it('preselects the mock call when the API suggests no bot, and sends today’s body', async () => {
    serveSuggest(null, 'job_has_no_bot');
    await opened(withFlag(INTERVIEWER_ME));
    await openConfirm();
    await waitFor(() => expect(chosen()).toMatch(/^Mock call/i));
    await createLink();
    expect(sends()[0].body).toEqual({ india_location_attested: true });
    expect(Object.keys(sends()[0].body)).not.toContain('r1_bot_id');
  });

  it('sends no bot when the mock call is chosen over the suggestion', async () => {
    serveSuggest(LIVE_A, 'job_bot');
    await opened(withFlag(INTERVIEWER_ME));
    await openConfirm();
    await waitFor(() => expect(chosen()).toContain(LIVE_A.name));
    await pick(INTERVIEW, /^Mock call/i);
    await createLink();
    expect(sends()[0].body).toEqual({ india_location_attested: true });
  });

  it('sends the bot that is chosen', async () => {
    serveSuggest(null, 'no_ashby_job');
    await opened(withFlag(INTERVIEWER_ME));
    await openConfirm();
    await pick(INTERVIEW, LIVE_B.name);
    await createLink();
    expect(sends()[0].body).toEqual({ india_location_attested: true, r1_bot_id: LIVE_B.id });
  });

  it('offers and preselects the suggested bot even when the caller’s list does not carry it', async () => {
    serveSuggest(UNLISTED, 'job_bot');
    await opened(withFlag(INTERVIEWER_ME));
    await openConfirm();
    await waitFor(() => expect(chosen()).toContain(UNLISTED.name));
    await createLink();
    expect(sends()[0].body).toEqual({ india_location_attested: true, r1_bot_id: UNLISTED.id });
  });

  it.each(['bot_not_found', 'bot_archived', 'bot_not_live'])('says the %s refusal as a sentence', async (code) => {
    serveSuggest(LIVE_A, 'job_bot');
    serveSend(fail(409, { error: code }));
    await opened(withFlag(INTERVIEWER_ME));
    await openConfirm();
    await waitFor(() => expect(chosen()).toContain(LIVE_A.name));
    await createLink();
    const alert = await screen.findByRole('alert');
    const text = (alert.textContent ?? '').trim();
    expect(text).not.toContain(code);
    expect(text).not.toMatch(/_/);
    expect(text).toMatch(/^[A-Z].*\s.*[.!]$/);
    expect(text).not.toBe(r1ErrorMessage('a_code_nobody_knows', 'send'));
  });

  it('names the select and every choice', async () => {
    serveSuggest(LIVE_A, 'job_bot');
    await opened(withFlag(INTERVIEWER_ME));
    await openConfirm();
    expect(namelessControls(document.body)).toEqual([]);
  });
});
