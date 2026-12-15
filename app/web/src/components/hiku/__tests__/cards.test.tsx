/**
 * The chat's cards, from server data only (R33), each checked in full before it is drawn:
 *   - the confirmation card: body from `preview` only (title, facts, lines, else one neutral line), the
 *     button from the server's label, every state, the server's pending beats the local clock, focus and
 *     a status line when the state changes, the errors of the confirm contract;
 *   - the `already_done` state, and the go-live card for a resumed job with its 13 facts and long lines;
 *   - the agent, test-call, report (table, CSV download, print view link) and digest cards;
 *   - `parseCard` / `parseReportPrint` with malformed payloads for every card: null (a neutral notice),
 *     never a throw.
 */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmCard, STOP_FIRST_TOOLS, leadLineCount } from '../cards/ConfirmCard';
import { AgentDraftCard } from '../cards/AgentDraftCard';
import { TestCallCard } from '../cards/TestCallCard';
import { DigestCard } from '../cards/DigestCard';
import { ReportCard, safeCsvName, saveBlob } from '../cards/ReportCard';
import { reportValueText } from '../cards/ReportBlocks';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import { ApiError } from '../../../lib/api-client';
import { parseCard, parseConfirmCard, parseReportPrint, type ConfirmCardData } from '../../../lib/hiku/cards';
import {
  DIALLER,
  GO_LIVE,
  PAUSE,
  serverHaltCard,
  serverPauseCard,
  serverResumeCard,
  SERVER_DIGEST_BODY,
  SERVER_DIGEST_CARD,
  serverGoLiveCard,
  serverReportCard,
  serverReportCsvFilename,
  serverReportPrint,
} from '../../../test/hikuServerFixtures';
import type { ActionOutcome } from '../../../lib/hiku/queries';
import type { HikuActionInfo } from '../../../lib/hiku/types';

const hikuReportCsv = vi.hoisted(() => vi.fn());
vi.mock('../../../api', () => ({ api: { hikuReportCsv: (...a: unknown[]) => hikuReportCsv(...a) } }));
// Not a wall-clock date: the cards are given this clock.

const NOW = Date.parse('2026-12-14T06:30:00Z');
const now = () => NOW;

const RAW_CARD = {
  id: 'a1',
  tool: 'ashby.enable_mapping',
  label: 'Go live',
  state: 'pending',
  preview: {
    title: 'Ready to go live',
    facts: [
      { label: 'Agent', value: 'Asha · backend screens (Christy · TA screening)' },
      { label: 'Waiting in that stage now', value: '14 candidates' },
    ],
  },
  preview_hash: 'hash-1',
  expires_at: new Date(NOW + 9 * 60_000 + 12_000).toISOString(),
};
const goLive = parseConfirmCard(RAW_CARD) as ConfirmCardData;
const pending: HikuActionInfo = { id: 'a1', state: 'pending', expires_at: goLive.expires_at };
const ok = (state: ActionOutcome extends infer O ? (O extends { ok: true; state: infer S } ? S : never) : never): ActionOutcome => ({ ok: true, state });

function renderConfirm(over: Partial<Parameters<typeof ConfirmCard>[0]> = {}) {
  const onConfirm = vi.fn().mockResolvedValue(ok('executed'));
  const onDecline = vi.fn().mockResolvedValue(ok('declined'));
  const onExpired = vi.fn();
  const view = render(<ConfirmCard card={goLive} action={pending} onConfirm={onConfirm} onDecline={onDecline} onExpired={onExpired} now={now} {...over} />);
  return { ...view, onConfirm, onDecline, onExpired };
}

afterEach(() => vi.useRealTimers());

describe('ConfirmCard', () => {
  it('pending: the preview title and facts, the server label, "Not yet", a countdown, no checkbox', async () => {
    const { container } = renderConfirm();
    const region = screen.getByRole('region', { name: 'Ready to go live' });
    expect(within(region).getByText(HIKU_COPY.needsConfirmation)).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Not yet' })).toBeInTheDocument();
    expect(within(region).getByText('14 candidates')).toBeInTheDocument();
    expect(within(region).getByText('Expires in 9:12')).toBeInTheDocument();
    expect(within(region).queryByRole('checkbox')).toBeNull();
    await expect(container).toHaveNoViolations();
  });

  it('confirm calls back; the label is whatever the server sent', async () => {
    const { onConfirm } = renderConfirm({ card: { ...goLive, label: 'Pause calls' } });
    await userEvent.click(screen.getByRole('button', { name: 'Pause calls' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('a preview with lines shows them; one with nothing shows the neutral line and the label as heading', () => {
    const { unmount } = renderConfirm({ card: { ...goLive, preview: { title: null, facts: [], lines: ['Christy calls you within 10 minutes.'] } } });
    expect(screen.getByText('Christy calls you within 10 minutes.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Go live' })).toBeInTheDocument();
    unmount();
    renderConfirm({ card: { ...goLive, preview: { title: null, facts: [], lines: [] } } });
    expect(screen.getByText('Check the details in the progress panel')).toBeInTheDocument();
  });

  const STATES: Array<[HikuActionInfo['state'], Partial<HikuActionInfo>, string]> = [
    ['confirmed', {}, HIKU_COPY.cardConfirmed],
    ['executed', {}, HIKU_COPY.cardExecuted],
    ['declined', { decided_by: 'button' }, HIKU_COPY.cardDeclined],
    ['declined', { decided_by: 'new_message' }, HIKU_COPY.cardDeclinedByMessage],
    ['expired', {}, HIKU_COPY.cardExpired],
    ['superseded', {}, HIKU_COPY.cardSuperseded],
    ['failed', {}, HIKU_COPY.cardFailed],
  ];
  for (const [state, extra, line] of STATES) {
    it(`${state}${extra.decided_by ? ` (${extra.decided_by})` : ''}: no buttons, the fixed line as a status`, () => {
      renderConfirm({ action: { ...pending, ...extra, state } });
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.getByRole('status')).toHaveTextContent(line);
    });
  }

  it('unknown: neither success nor failure; the server sentence as a status with an icon; no button', async () => {
    const sentence = "I couldn't tell yet whether that went through. I'll check before doing anything else.";
    const { container } = renderConfirm({ action: { ...pending, state: 'unknown', message: sentence } });
    expect(screen.queryByRole('button')).toBeNull();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(sentence);
    expect(status.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(status).not.toHaveTextContent(HIKU_COPY.cardExecuted);
    expect(status).not.toHaveTextContent(HIKU_COPY.cardFailed);
    expect(container.querySelector('[data-hiku-card="confirm"]')).toHaveAttribute('data-hiku-card-state', 'unknown');
    await expect(container).toHaveNoViolations();
  });

  it('unknown with no server sentence: the fixed line', () => {
    renderConfirm({ action: null, card: { ...goLive, state: 'unknown' } });
    expect(screen.getByRole('status')).toHaveTextContent("Hiku couldn't confirm whether this went through yet.");
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('confirmed (still running) keeps its in-progress line', () => {
    renderConfirm({ action: { ...pending, state: 'confirmed' } });
    expect(screen.getByRole('status')).toHaveTextContent(HIKU_COPY.cardConfirmed);
  });

  it('500 hiku_error on a confirm: "check whether it went through"; the alert goes once a read shows it settled', async () => {
    const { rerender, onDecline, onExpired } = renderConfirm({ onConfirm: vi.fn().mockResolvedValue({ ok: false, error: 'hiku_error', message: null }) });
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Something failed on Hiku's side. Check whether it went through before trying again.");
    expect(screen.getByRole('alert')).not.toHaveTextContent('nothing was done');
    expect(screen.getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    rerender(<ConfirmCard card={goLive} action={{ ...pending, state: 'executed' }} onConfirm={vi.fn()} onDecline={onDecline} onExpired={onExpired} now={now} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Done.');
  });

  it('500 hiku_error on a decline keeps "so nothing was done"', async () => {
    renderConfirm({ onDecline: vi.fn().mockResolvedValue({ ok: false, error: 'hiku_error', message: null }) });
    await userEvent.click(screen.getByRole('button', { name: 'Not yet' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_COPY.cardHikuError);
  });

  it('the confirm button is described by the card lines', () => {
    renderConfirm({ card: { ...goLive, preview: { title: 'T', facts: [], lines: ['Christy calls candidates who reach that stage.', 'Second line.'] } } });
    expect(screen.getByRole('button', { name: 'Go live' })).toHaveAccessibleDescription('Christy calls candidates who reach that stage. Second line.');
  });

  it('a card taller than the chat area repeats its decisive line directly above the buttons (hidden from screen readers)', () => {
    const card = parseConfirmCard(serverGoLiveCard({ id: 'a1', expiresAt: goLive.expires_at })) as ConfirmCardData;
    const height = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { height: this.matches('section') ? 1400 : 0, top: 0, bottom: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const room = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-hiku-scroller') ? 600 : 0;
    });
    const { container, unmount } = render(
      <div data-hiku-scroller="">
        <ConfirmCard card={card} action={pending} onConfirm={vi.fn()} onDecline={vi.fn()} onExpired={vi.fn()} now={now} />
      </div>,
    );
    const repeat = container.querySelector('[data-hiku-card-repeat]') as HTMLElement;
    expect(repeat).toHaveTextContent(GO_LIVE.enableWho);
    expect(repeat).toHaveAttribute('aria-hidden', 'true');
    // Directly above the buttons.
    const button = screen.getByRole('button', { name: 'Go live' });
    expect(repeat.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(repeat.nextElementSibling).toContainElement(button);
    expect(repeat.parentElement).toHaveAttribute("data-hiku-card-actions", "");
    unmount();
    room.mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-hiku-scroller') ? 2000 : 0;
    });
    const short = render(
      <div data-hiku-scroller="">
        <ConfirmCard card={card} action={pending} onConfirm={vi.fn()} onDecline={vi.fn()} onExpired={vi.fn()} now={now} />
      </div>,
    );
    expect(short.container.querySelector('[data-hiku-card-repeat]')).toBeNull();
    height.mockRestore();
    room.mockRestore();
  });

  it('already_done read back from the server (no answer on this page): the sentence from its code', () => {
    const card = parseConfirmCard({ ...RAW_CARD, state: 'already_done', code: 'already_paused' }) as ConfirmCardData;
    expect(card.code).toBe('already_paused');
    renderConfirm({ action: null, card });
    expect(screen.getByRole('status')).toHaveTextContent('Already done. That job is already paused.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('the halt card at its longest (7 lines, 5 facts) and the resume card that lasts two minutes', async () => {
    const halt = parseConfirmCard(serverHaltCard({ id: 'h1', expiresAt: new Date(NOW + 10 * 60_000).toISOString() })) as ConfirmCardData;
    const { container, unmount } = renderConfirm({ card: halt, action: { id: 'h1', state: 'pending', expires_at: halt.expires_at } });
    const region = screen.getByRole('region', { name: DIALLER.haltTitle });
    // Stop first: the escalation line and "This stops new calls…" lead, the other five under "What this does".
    expect(region.querySelectorAll('[data-hiku-card-lines] p')).toHaveLength(2);
    expect(region.querySelectorAll('[data-hiku-card-more-lines] p')).toHaveLength(5);
    expect(region.querySelectorAll('dt')).toHaveLength(5);
    expect(within(region).getByRole('button', { name: DIALLER.haltLabel })).toBeInTheDocument();
    await expect(container).toHaveNoViolations();
    unmount();
    vi.useFakeTimers();
    let clock = NOW;
    const resume = parseConfirmCard(serverResumeCard({ id: 'r1', expiresAt: new Date(NOW + 120_000).toISOString() })) as ConfirmCardData;
    const view = renderConfirm({ card: resume, action: { id: 'r1', state: 'pending', expires_at: resume.expires_at }, now: () => clock });
    expect(screen.getByText('Expires in 2:00')).toBeInTheDocument();
    clock += 61_000;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText('Expires in 0:59')).toBeInTheDocument();
    clock += 60_000;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(view.onExpired).toHaveBeenCalledTimes(1);
  });

  it('no known action and no card state: no longer waiting', () => {
    renderConfirm({ action: null, card: { ...goLive, state: null } });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(HIKU_COPY.cardClosed);
  });

  it('leaving pending moves focus to the heading and says the new state', () => {
    const { rerender, onConfirm, onDecline, onExpired } = renderConfirm();
    expect(screen.getByRole('heading', { name: 'Ready to go live' })).not.toHaveFocus();
    rerender(
      <ConfirmCard card={goLive} action={{ ...pending, state: 'executed' }} onConfirm={onConfirm} onDecline={onDecline} onExpired={onExpired} now={now} />,
    );
    expect(screen.getByRole('heading', { name: 'Ready to go live' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Done.');
  });

  const ERRORS: Array<[ActionOutcome, string]> = [
    [{ ok: false, error: 'unreachable', message: null }, HIKU_COPY.cardUnreachable],
    [{ ok: false, error: 'audit_unavailable', message: 'Nothing was done; try again in a minute.' }, 'Nothing was done; try again in a minute.'],
    [{ ok: false, error: 'failed', message: null }, HIKU_COPY.cardRequestFailed],
  ];
  for (const [outcome, text] of ERRORS) {
    it(`${outcome.ok ? '' : outcome.error}: the card stays pending and says "${text}"`, async () => {
      renderConfirm({ onConfirm: vi.fn().mockResolvedValue(outcome) });
      await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      expect(screen.getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    });
  }

  it('the server says pending: the buttons stay at the local expiry, and the chat is read once', async () => {
    vi.useFakeTimers();
    let clock = NOW + 9 * 60_000 + 10_000;
    const { onExpired } = renderConfirm({ now: () => clock });
    expect(screen.getByText('Expires in 0:02')).toBeInTheDocument();
    clock += 3_000;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    expect(screen.getByText('Expires in 0:00')).toBeInTheDocument();
  });

  it('a card that just arrived takes focus on its heading', () => {
    renderConfirm({ focusOnMount: true });
    expect(screen.getByRole('heading', { name: 'Ready to go live' })).toHaveFocus();
  });

  it('already_done: neutral, "Already done." with the server sentence and an icon, no button, not a failure', async () => {
    const { container } = renderConfirm({ action: { ...pending, state: 'already_done', message: GO_LIVE.alreadyLive } });
    expect(screen.queryByRole('button')).toBeNull();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(`Already done. ${GO_LIVE.alreadyLive}`);
    expect(status.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(status).not.toHaveTextContent(HIKU_COPY.cardFailed);
    const card = container.querySelector('[data-hiku-card="confirm"]') as HTMLElement;
    expect(card).toHaveAttribute('data-hiku-card-state', 'already_done');
    expect(card.className).not.toMatch(/error|warning|danger/);
    expect(screen.queryByRole('alert')).toBeNull();
    await expect(container).toHaveNoViolations();
  });

  it('already_done without a sentence: "Already done." alone', () => {
    renderConfirm({ action: { ...pending, state: 'already_done' } });
    expect(screen.getByRole('status')).toHaveTextContent(/^Already done\.$/);
  });

  it('the go-live card for a resumed job: 13 facts, both lines first and at body size, ids wrap', async () => {
    const card = parseConfirmCard(serverGoLiveCard({ id: 'a1', expiresAt: goLive.expires_at })) as ConfirmCardData;
    expect(card).not.toBeNull();
    const { container } = renderConfirm({ card });
    const region = screen.getByRole('region', { name: GO_LIVE.enableTitle });
    expect(region.querySelectorAll('dt')).toHaveLength(13);
    expect(within(region).getByText('f3b2c1d0-9e8f-4a7b-8c6d-5e4f3a2b1c0d')).toHaveClass('[overflow-wrap:anywhere]');
    const who = within(region).getByText(GO_LIVE.enableWho);
    expect(GO_LIVE.enableWho.length).toBeGreaterThan(280);
    expect(who.parentElement).toHaveClass('text-sm', 'text-ink');
    // The sentence saying who is called comes before the facts.
    const firstFact = region.querySelector('dl') as HTMLElement;
    expect(who.compareDocumentPosition(firstFact) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(region).getByText(GO_LIVE.windowOpen)).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    await expect(container).toHaveNoViolations();
  });
});

describe('ConfirmCard: stop cards put their buttons first, every other card reads first', () => {
  const exp = new Date(NOW + 10 * 60_000).toISOString();
  const cardFor = (raw: Parameters<typeof parseConfirmCard>[0]) => parseConfirmCard(raw) as ConfirmCardData;
  const layout = (container: HTMLElement) => container.querySelector('[data-hiku-card="confirm"]')?.getAttribute('data-hiku-card-layout');
  const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  it('the list names exactly the two tools that stop calls', () => {
    expect([...STOP_FIRST_TOOLS].sort()).toEqual(['ashby.pause_mapping', 'dialler.pause_all']);
    expect(leadLineCount([DIALLER.pauseEscalate, DIALLER.pauseEveryJob, DIALLER.pauseClear])).toBe(2);
    expect(leadLineCount([DIALLER.pauseEveryJob, DIALLER.pauseClear])).toBe(1);
    expect(leadLineCount([DIALLER.pauseEscalate])).toBe(1);
    expect(leadLineCount([])).toBe(0);
  });

  it('halt (escalation): heading, the two decisive lines, the buttons, then "What this does" with the rest and the facts', async () => {
    const card = cardFor(serverHaltCard({ id: 'h1', expiresAt: exp }));
    const { container } = renderConfirm({ card, action: { id: 'h1', state: 'pending', expires_at: exp } });
    expect(layout(container)).toBe('stop-first');
    const lead = container.querySelector('[data-hiku-card-lines]') as HTMLElement;
    expect([...lead.querySelectorAll('p')].map((p) => p.textContent)).toEqual([DIALLER.pauseEscalate, DIALLER.pauseEveryJob]);
    const button = screen.getByRole('button', { name: DIALLER.haltLabel });
    const what = screen.getByRole('heading', { level: 4, name: 'What this does' });
    const facts = container.querySelector('dl') as HTMLElement;
    expect(before(lead, button)).toBe(true);
    expect(before(button, what)).toBe(true);
    expect(before(what, facts)).toBe(true);
    // No repeat: the decisive line is already right above the buttons.
    expect(container.querySelector('[data-hiku-card-repeat]')).toBeNull();
    // The description still carries every line.
    const description = button.getAttribute('aria-describedby') ?? '';
    expect(description.split(' ')).toHaveLength(2);
    for (const line of serverHaltCard({ id: 'h1', expiresAt: exp }).preview.lines ?? []) expect(button).toHaveAccessibleDescription(expect.stringContaining(line));
    await expect(container).toHaveNoViolations();
  });

  it('halt without escalation leads with "This stops new calls…" alone', () => {
    const raw = serverHaltCard({ id: 'h2', expiresAt: exp });
    const card = cardFor({ ...raw, preview: { ...raw.preview, lines: (raw.preview.lines ?? []).slice(1) } });
    const { container } = renderConfirm({ card, action: { id: 'h2', state: 'pending', expires_at: exp } });
    expect([...container.querySelectorAll('[data-hiku-card-lines] p')].map((p) => p.textContent)).toEqual([DIALLER.pauseEveryJob]);
  });

  it('pause one job: its one line, the buttons, then the facts under "What this does"', async () => {
    const card = cardFor(serverPauseCard({ id: 'p1', expiresAt: exp }));
    const { container } = renderConfirm({ card, action: { id: 'p1', state: 'pending', expires_at: exp } });
    expect(layout(container)).toBe('stop-first');
    const button = screen.getByRole('button', { name: PAUSE.label });
    expect(before(screen.getByText(PAUSE.christy), button)).toBe(true);
    expect(before(button, screen.getByRole('heading', { name: 'What this does' }))).toBe(true);
    expect(container.querySelector('[data-hiku-card-more-lines]')).toBeNull();
    expect(button).toHaveAccessibleDescription(PAUSE.christy);
    await expect(container).toHaveNoViolations();
  });

  for (const [name, raw] of [
    ['go live (starts calls)', serverGoLiveCard({ id: 's1', expiresAt: exp })],
    ['resume (starts calls)', serverResumeCard({ id: 's2', expiresAt: exp })],
    ['Lexy on a job (starts interviews)', { ...serverGoLiveCard({ id: 's3', expiresAt: exp }), tool: 'ashby.map_ai_interview', label: 'Put Lexy on' }],
    ['a tool this page does not know', { ...serverHaltCard({ id: 's4', expiresAt: exp }), tool: 'dialler.something_new' }],
  ] as const) {
    it(`${name}: reading first, the buttons after every line and fact, no "What this does"`, () => {
      const card = cardFor(raw);
      const { container } = renderConfirm({ card, action: { id: card.id, state: 'pending', expires_at: exp } });
      expect(layout(container)).toBe('reading-first');
      const button = screen.getByRole('button', { name: card.label });
      expect(before(container.querySelector('dl') as HTMLElement, button)).toBe(true);
      expect(container.querySelectorAll('[data-hiku-card-lines] p')).toHaveLength(card.preview.lines.length);
      expect(screen.queryByRole('heading', { name: 'What this does' })).toBeNull();
    });
  }

  it('a settled stop card keeps its order and shows its state line, no buttons', () => {
    const card = cardFor(serverHaltCard({ id: 'h3', expiresAt: exp }));
    renderConfirm({ card, action: { id: 'h3', state: 'executed', expires_at: exp } });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Done.');
    expect(screen.getByRole('heading', { name: 'What this does' })).toBeInTheDocument();
  });
});

describe('the other cards', () => {
  it('agent draft (F2): name, line, Draft, the first questions, the rest, and its two buttons', async () => {
    const onPrefill = vi.fn();
    const { container } = render(
      <MemoryRouter>
        <AgentDraftCard
          card={{
            type: 'agent_draft', role_id: 'r1', agent_name: 'Asha · backend screens',
            subtitle: 'Christy · TA screening · Cold call · Senior Backend Engineer', status: 'draft', question_count: 7,
            questions: [{ text: 'Walk me through your current role.' }, { text: 'Which Go services have you owned in production?' }],
            more_topics: ['notice period', 'location'],
          }}
          onPrefill={onPrefill}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Asha · backend screens' })).toBeInTheDocument();
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('5 more: notice period, location')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review all 7 questions' })).toHaveAttribute('href', '/roles');
    await userEvent.click(screen.getByRole('button', { name: 'Change the opener' }));
    expect(onPrefill).toHaveBeenCalledWith('Change the opener');
    await expect(container).toHaveNoViolations();
  });

  it('test call (F3): duration, verdict and score, levels, transcript link; a failed one "Did not finish"', async () => {
    const card = {
      type: 'test_call' as const, candidate_id: 'cand-1', state: 'done' as const, duration_s: 372, verdict: 'borderline' as const, overall_score: 71,
      subtitle: 'To your phone · scored on the 8-metric Scorebar',
      metrics: [{ name: 'Technical depth', level: 3, max: 4 }],
    };
    const { container, unmount } = render(
      <MemoryRouter>
        <TestCallCard card={card} onPrefill={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Test call · 6 min 12 s' })).toBeInTheDocument();
    expect(screen.getByText('Borderline · 71')).toBeInTheDocument();
    expect(screen.getByText('3 of 4')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Read the transcript' })).toHaveAttribute('href', '/candidates/cand-1');
    expect(screen.getByRole('button', { name: 'Call me again' })).toBeInTheDocument();
    await expect(container).toHaveNoViolations();
    unmount();
    render(
      <MemoryRouter>
        <TestCallCard card={{ ...card, state: 'failed', verdict: null, overall_score: null }} onPrefill={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Did not finish')).toBeInTheDocument();
  });

});

function renderReport(card = serverReportCard()) {
  return render(
    <MemoryRouter initialEntries={['/ask-hiku/c1']}>
      <ReportCard card={card} />
    </MemoryRouter>,
  );
}

describe('ReportCard', () => {
  afterEach(() => {
    hikuReportCsv.mockReset();
    vi.restoreAllMocks();
  });

  it('title, scope, then each block: heading, clock note and as-of line visible, a real table', async () => {
    const { container } = renderReport();
    const region = screen.getByRole('region', { name: 'Job report, 2026-12-08 to 2026-12-14' });
    expect(within(region).getByText('One job: Senior Backend Engineer - Payments Platform')).toBeInTheDocument();
    expect(within(region).getByRole('heading', { level: 4, name: 'Pipeline and verdicts' })).toBeInTheDocument();
    expect(within(region).getByText('These figures use IST days. Verdict counts leave out candidates whose result is blocked from use.')).toBeVisible();
    expect(within(region).getByText('Data as of 2026-12-14 09:30 (IST)')).toBeVisible();
    expect(within(region).getByText('These figures use UTC days, not IST days. Verdict counts include candidates whose result is blocked from use.')).toBeVisible();
    expect(within(region).getByText('Data as of: not available')).toBeVisible();
    const table = within(region).getByRole('table', { name: 'Pipeline and verdicts' });
    expect(table).toHaveAccessibleDescription('These figures use IST days. Verdict counts leave out candidates whose result is blocked from use. Data as of 2026-12-14 09:30 (IST)');
    expect(within(table).getByRole('columnheader', { name: 'Figure' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'Came in' })).toBeInTheDocument();
    const value = within(table).getByRole('cell', { name: '1,240' });
    expect(value).toHaveClass('text-right');
    expect(table).toHaveClass('tabular-nums');
    expect(within(table).getByRole('cell', { name: 'not available' })).toHaveClass('text-ink-secondary');
    expect(within(region).getByRole('cell', { name: '61.0% (73 of 120)' })).toHaveClass('text-ink');
    await expect(container).toHaveNoViolations();
  });

  it('Download CSV: busy while it runs, then saved under the server file name', async () => {
    let finish: (v: { blob: Blob; filename: string | null }) => void = () => {};
    hikuReportCsv.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    renderReport();
    const button = screen.getByRole('button', { name: 'Download CSV' });
    await userEvent.click(button);
    expect(hikuReportCsv).toHaveBeenCalledWith(serverReportCard().report_id);
    // Busy without being disabled: focus stays on the button through the download.
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).not.toBeDisabled();
    expect(button).toHaveFocus();
    await userEvent.click(button);
    expect(hikuReportCsv).toHaveBeenCalledTimes(1);
    await act(async () => finish({ blob: new Blob(['report,scope\n'], { type: 'text/csv' }), filename: serverReportCsvFilename() }));
    expect(names).toEqual([serverReportCsvFilename()]);
    expect(button).not.toHaveAttribute('aria-disabled');
    expect(button).toHaveFocus();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a download with no file name from the server falls back to the report id', async () => {
    hikuReportCsv.mockResolvedValueOnce({ blob: new Blob(['x']), filename: null });
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    renderReport();
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(names).toEqual([`hiku-report-${serverReportCard().report_id}.csv`]);
  });

  const FAILURES: Array<[string, unknown, string]> = [
    ['404 (off, or not yours)', new ApiError('not_found', 404, 'not_found'), HIKU_COPY.reportUnavailable],
    ['500', new ApiError('hiku_error', 500, 'hiku_error'), HIKU_COPY.downloadFailed],
    ['no answer', new ApiError('Could not reach the server.', 0), HIKU_COPY.downloadFailed],
  ];
  for (const [name, error, text] of FAILURES) {
    it(`a failed download (${name}) says so in plain words`, async () => {
      hikuReportCsv.mockRejectedValueOnce(error);
      renderReport();
      await userEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      expect(screen.getByRole('button', { name: 'Download CSV' })).toBeEnabled();
    });
  }

  it('Print view opens the print route; each button only when the server offers the format', () => {
    const { unmount } = renderReport();
    expect(screen.getByRole('link', { name: 'Print view' })).toHaveAttribute('href', `/ask-hiku/reports/${serverReportCard().report_id}/print`);
    unmount();
    renderReport({ ...serverReportCard(), exports: ['csv'] });
    expect(screen.queryByRole('link', { name: 'Print view' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeInTheDocument();
  });
});

describe('report values and file names', () => {
  it('values as the server sent them: whole numbers grouped, others never rounded, -0 is 0, strings as they came', () => {
    expect(reportValueText(1240)).toBe('1,240');
    expect(reportValueText(0)).toBe('0');
    expect(reportValueText(-0)).toBe('0');
    expect(reportValueText(3.14159265)).toBe('3.14159265');
    expect(reportValueText(2.5)).toBe('2.5');
    expect(reportValueText(-12)).toBe('-12');
    expect(reportValueText(1e21)).toBe('1e+21');
    expect(reportValueText('61.0% (73 of 120)')).toBe('61.0% (73 of 120)');
  });

  it('a very long value wraps in its cell instead of being cut', () => {
    const long = '9'.repeat(80);
    const card = serverReportCard();
    renderReport({ ...card, blocks: [{ ...card.blocks[0], rows: [{ label: 'Came in', value: long }] }] });
    const cell = screen.getByRole('cell', { name: long });
    expect(cell).toHaveClass('[overflow-wrap:anywhere]');
    expect(cell).not.toHaveClass('whitespace-nowrap');
  });

  it('the saved file name: no control, bidi, colon or slash characters, always .csv, else the fallback', () => {
    const rlo = String.fromCharCode(0x202e);
    const fb = 'hiku-report-1.csv';
    expect(safeCsvName('hiku-report-1.csv', fb)).toBe('hiku-report-1.csv');
    expect(safeCsvName(`evil${rlo}vsc.exe`, fb)).toBe('evilvsc.exe.csv');
    expect(safeCsvName('a:b\u0007c.CSV', fb)).toBe('abc.CSV');
    expect(safeCsvName('report', fb)).toBe('report.csv');
    expect(safeCsvName('..', fb)).toBe(fb);
    expect(safeCsvName(`${rlo}`, fb)).toBe(fb);
    expect(safeCsvName(null, fb)).toBe(fb);
  });

  it('the download link is released after a minute, not at once', () => {
    vi.useFakeTimers();
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: revoke });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    saveBlob(new Blob(['x']), 'a.csv');
    vi.advanceTimersByTime(1_000);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(revoke).toHaveBeenCalledWith('blob:x');
    vi.restoreAllMocks();
  });

  it('Download CSV and Print view are described by the card title', () => {
    renderReport();
    expect(screen.getByRole('button', { name: 'Download CSV' })).toHaveAccessibleDescription('Job report, 2026-12-08 to 2026-12-14');
    expect(screen.getByRole('link', { name: 'Print view' })).toHaveAccessibleDescription('Job report, 2026-12-08 to 2026-12-14');
  });
});

describe('DigestCard', () => {
  it('the server body, one line per item with an icon and its count, the closing line', async () => {
    const { container } = render(<DigestCard card={SERVER_DIGEST_CARD} body={SERVER_DIGEST_BODY} />);
    expect(screen.getByText('Today so far:')).toBeInTheDocument();
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      "Christy's calling is halted.",
      '2 Ashby Live Jobs operations have failed.',
      '3 Christy callbacks are overdue.',
      '1 of my confirmed actions still have an unclear outcome.',
    ]);
    for (const li of items) expect(li.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(within(items[2]).getByText('3').tagName).toBe('STRONG');
    expect(screen.getByText('Ask me for details.')).toBeInTheDocument();
    // Every line the card shows is in the body, word for word.
    for (const li of items) expect(SERVER_DIGEST_BODY).toContain(li.textContent ?? '-');
    await expect(container).toHaveNoViolations();
  });

  it('a body that is not the fixed wording for these counts is shown as it came, without the list', () => {
    render(<DigestCard card={SERVER_DIGEST_CARD} body="Today so far: something else. Ask me for details." />);
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByText('Today so far: something else. Ask me for details.')).toBeInTheDocument();
  });
});

describe('parseCard: malformed payloads never draw and never throw', () => {
  const AGENT = {
    type: 'agent_draft', role_id: 'r', agent_name: 'A', subtitle: 'S', status: 'draft', question_count: 2, questions: [{ text: 'Q' }], more_topics: ['x'],
  };
  const CALL = { type: 'test_call', candidate_id: 'c', state: 'done', duration_s: 10, verdict: 'select', overall_score: 80, subtitle: 's', metrics: [{ name: 'm', level: 1, max: 4 }] };
  const REPORT = serverReportCard();
  const BLOCK = REPORT.blocks[0];
  const DIGEST = SERVER_DIGEST_CARD;

  it('the unknown state and the unresolved notice card parse', () => {
    expect(parseConfirmCard({ ...RAW_CARD, state: 'unknown' })?.state).toBe('unknown');
    expect(parseCard({ type: 'unresolved', pending_action_id: 'a1' })).toEqual({ kind: 'unresolved', card: { type: 'unresolved', pending_action_id: 'a1' } });
    expect(parseCard({ type: 'unresolved' })).toBeNull();
    expect(parseCard({ type: 'unresolved', pending_action_id: 7 })).toBeNull();
    // A state word from a future server still degrades to the neutral notice.
    expect(parseCard({ ...RAW_CARD, state: 'reconciling' })).toBeNull();
  });

  it('the well-formed ones parse', () => {
    expect(parseCard(RAW_CARD)?.kind).toBe('confirm');
    expect(parseCard(AGENT)?.kind).toBe('agent_draft');
    expect(parseCard(CALL)?.kind).toBe('test_call');
    expect(parseCard(REPORT)?.kind).toBe('report');
    expect(parseCard(DIGEST)?.kind).toBe('digest');
    expect(parseCard({ type: 'verify', status: 'verified' })?.kind).toBe('verify');
  });

  const BAD: Array<[string, unknown]> = [
    ['not an object', 'card'],
    ['an array', [RAW_CARD]],
    ['unknown type', { type: 'brand_new' }],
    ['confirm: no id', { ...RAW_CARD, id: '' }],
    ['confirm: label not a string', { ...RAW_CARD, label: 7 }],
    ['confirm: bad expiry', { ...RAW_CARD, expires_at: 'soon' }],
    ['confirm: unknown state', { ...RAW_CARD, state: 'maybe' }],
    ['confirm: preview not an object', { ...RAW_CARD, preview: 'x' }],
    ['confirm: facts not an array', { ...RAW_CARD, preview: { facts: 'x' } }],
    ['confirm: a fact with a number value', { ...RAW_CARD, preview: { facts: [{ label: 'a', value: 3 }] } }],
    ['confirm: lines with a non-string', { ...RAW_CARD, preview: { lines: ['ok', null] } }],
    ['confirm: title not a string', { ...RAW_CARD, preview: { title: ['x'] } }],
    ['agent: unknown status', { ...AGENT, status: 'gone' }],
    ['agent: question_count not finite', { ...AGENT, question_count: Number.POSITIVE_INFINITY }],
    ['agent: question_count fractional', { ...AGENT, question_count: 1.5 }],
    ['agent: questions not objects', { ...AGENT, questions: ['Q'] }],
    ['agent: topics with a number', { ...AGENT, more_topics: [1] }],
    ['call: unknown state', { ...CALL, state: 'ringing' }],
    ['call: unknown verdict', { ...CALL, verdict: 'great' }],
    ['call: NaN duration', { ...CALL, duration_s: Number.NaN }],
    ['call: negative duration', { ...CALL, duration_s: -1 }],
    ['call: metric with max 0', { ...CALL, metrics: [{ name: 'm', level: 1, max: 0 }] }],
    ['call: metric level a string', { ...CALL, metrics: [{ name: 'm', level: '1', max: 4 }] }],
    ['report: no report id', { ...REPORT, report_id: '' }],
    ['report: no scope', { ...REPORT, scope: undefined }],
    ['report: blocks not an array', { ...REPORT, blocks: {} }],
    ['report: a block with no heading', { ...REPORT, blocks: [{ ...BLOCK, heading: '' }] }],
    ['report: a block note not a string', { ...REPORT, blocks: [{ ...BLOCK, note: 1 }] }],
    ['report: rows not an array', { ...REPORT, blocks: [{ ...BLOCK, rows: 'x' }] }],
    ['report: a row value a boolean', { ...REPORT, blocks: [{ ...BLOCK, rows: [{ label: 'Came in', value: true }] }] }],
    ['report: a row value NaN', { ...REPORT, blocks: [{ ...BLOCK, rows: [{ label: 'Came in', value: Number.NaN }] }] }],
    ['report: a row with no label', { ...REPORT, blocks: [{ ...BLOCK, rows: [{ label: '', value: 1 }] }] }],
    ['report: exports with a number', { ...REPORT, exports: ['csv', 3] }],
    ['report: the old design shape', { type: 'report', report_id: 'r', title: 't', range_label: 'r', data_as_of: '2026-12-14T03:30:00Z', metrics: [] }],
    ['digest: no items', { type: 'digest', items: [] }],
    ['digest: the old design shape', { type: 'digest', date_label: 'd', metrics: [] }],
    ['digest: an unknown code', { type: 'digest', items: [{ code: 'weather', count: 1 }] }],
    ['digest: a code twice', { type: 'digest', items: [{ code: 'dialler_halted', count: 1 }, { code: 'dialler_halted', count: 1 }] }],
    ['digest: a fractional count', { type: 'digest', items: [{ code: 'appointments_overdue', count: 1.5 }] }],
    ['digest: a negative count', { type: 'digest', items: [{ code: 'appointments_overdue', count: -1 }] }],
    ['verify: unknown status', { type: 'verify', status: 'fine' }],
  ];
  for (const [name, raw] of BAD) {
    it(`${name}: null`, () => {
      expect(() => parseCard(raw)).not.toThrow();
      expect(parseCard(raw)).toBeNull();
    });
  }

  it('the print export parses; a malformed one is null', () => {
    const print = serverReportPrint();
    expect(parseReportPrint(print)).toEqual(print);
    // An unknown kind (never shown) is drawn all the same: each retry would be another audited export.
    expect(parseReportPrint({ ...print, kind: 'weekly' })?.title).toBe(print.title);
    expect(parseReportPrint({ ...print, kind: undefined })?.kind).toBe('');
    expect(parseReportPrint({ ...print, kind: 3 })).toBeNull();
    expect(parseReportPrint({ ...print, footer: undefined })).toBeNull();
    expect(parseReportPrint({ ...print, lines: [1] })).toBeNull();
    expect(parseReportPrint({ ...print, blocks: [{ heading: 'h' }] })).toBeNull();
    expect(parseReportPrint('print')).toBeNull();
  });

  it('already_done parses as a card state (a later server may send it)', () => {
    expect(parseConfirmCard({ ...RAW_CARD, state: 'already_done' })?.state).toBe('already_done');
  });

  it('a getter that throws is caught', () => {
    const hostile = { type: 'agent_draft', get role_id(): string { throw new Error('boom'); } };
    expect(parseCard(hostile)).toBeNull();
  });

  it('strings on a card are cleaned', () => {
    const rlo = String.fromCharCode(0x202e);
    const parsed = parseConfirmCard({ ...RAW_CARD, preview: { title: `Ready${rlo} to go live`, facts: [{ label: 'A', value: `x${rlo}y` }] } });
    expect(parsed?.preview.title).toBe('Ready to go live');
    expect(parsed?.preview.facts[0].value).toBe('xy');
  });
});
