/**
 * The Ask Hiku page (design 8.3) against a mocked API: every state renders, an idle chat asks nothing
 * after its reads, a send shows at once and a failed one is retried under the SAME client id, the poll
 * runs only while a turn is active and stops on turn_end, and the limit, switched-off and sign-in states
 * disable the composer with the design's sentences. The reports slice: the morning digest switch in the
 * chat's menu and the one digest request on opening; the go-live `already_done` answer.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AskHikuPage } from './AskHikuPage';
import { ApiError } from '../lib/api-client';
import { createAppQueryClient } from '../lib/query/client';
import { HIKU_COPY, HIKU_FEEDBACK_TEXT, HIKU_UPLOAD_TEXT } from '../lib/hiku/copy';
import { resetUploadsForTests } from '../lib/hiku/uploads';
import { resetDigestForTests } from '../lib/hiku/digest';
import { GO_LIVE } from '../test/hikuServerFixtures';
import type {
  HikuConversationDetailResponse,
  HikuConversationSummary,
  HikuEventsResponse,
  HikuHealthResponse,
  HikuMessage,
  HikuProgressResponse,
} from '../lib/hiku/types';

const api = vi.hoisted(() => ({
  hikuListConversations: vi.fn(),
  hikuCreateConversation: vi.fn(),
  hikuGetConversation: vi.fn(),
  hikuSendMessage: vi.fn(),
  hikuEvents: vi.fn(),
  hikuCancelTurn: vi.fn(),
  hikuProgress: vi.fn(),
  hikuHealth: vi.fn(),
  hikuConfirmAction: vi.fn(),
  hikuArchiveConversation: vi.fn(),
  hikuRenameConversation: vi.fn(),
  hikuDeleteConversation: vi.fn(),
  hikuRateReply: vi.fn(),
  hikuClearReplyRating: vi.fn(),
  hikuUploadAttachment: vi.fn(),
  hikuDeclineAction: vi.fn(),
  hikuReportCsv: vi.fn(),
  hikuDigest: vi.fn(),
  hikuDigestOptIn: vi.fn(),
  getCandidate: vi.fn(),
}));
vi.mock('../api', () => ({ api }));

const role = vi.hoisted(() => ({ value: 'admin' as 'admin' | 'interviewer' }));
vi.mock('../lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/auth')>()),
  useAuth: () => ({ role: role.value, me: { userId: 'u1', email: 'a@example.com', role: role.value, active: true, hiku: true } }),
  useAuthMe: () => ({ userId: 'u1', email: 'a@example.com', role: role.value, active: true, hiku: true }),
  useAuthUserId: () => 'u1',
  useIsSharedViewer: () => false,
}));

const CID = '11111111-2222-4333-8444-555555555555';
const T0 = '2026-12-14T06:30:00.000Z';
/** The chat list groups by today's date: a chat's last message is now, whatever day the suite runs. */
const NOW_ISO = new Date().toISOString();

const summary = (over: Partial<HikuConversationSummary> = {}): HikuConversationSummary => ({
  id: CID, title: 'Senior Backend Engineer screening', kind: 'setup_christy', status: 'active',
  created_at: T0, last_message_at: NOW_ISO, ...over,
});

const message = (seq: number, over: Partial<HikuMessage> = {}): HikuMessage => ({
  id: `m${seq}`, seq, author: 'hiku', kind: 'text', body: `Hiku line ${seq}`, card: null, turn_id: 't1', created_at: T0, ...over,
});

function detail(over: Partial<HikuConversationDetailResponse> = {}): HikuConversationDetailResponse {
  return {
    conversation: summary(),
    messages: [message(1, { author: 'user', body: 'Create a screening agent for Senior Backend Engineer.' }), message(2, { body: 'Two things before I draft:\n\n1. Cold call?\n2. Which job?' })],
    has_more: false,
    last_seq: 2,
    turn: { id: 't1', state: 'done', status: null },
    pending_action: null,
    ...over,
  };
}

const progress: HikuProgressResponse = {
  progress: { role_and_jd: 'done', questions: 'done', scorecard: 'not_started', test_call: 'not_started', go_live: 'unknown' },
  actions: [{ id: 'l1', tool: 'agents.get', label: 'Read the JD (2 pages)', state: 'ok', http_status: 200, started_at: '2026-12-14T06:34:00Z', finished_at: null }],
};

const healthy: HikuHealthResponse = {
  enabled: true, brain_configured: true, login_state: 'ok', halted: false, model: 'claude-opus-5-5', effort: 'requested: medium',
  allowance: { utilization: 0.2, resets_at: null, using_overage: false, stop_at: 0.95 },
  today: { steps_used: 3, steps_limit: 100, usd_used: 0.1, usd_limit: 5 },
  capabilities_on: [],
};

const workingRow = () => document.querySelector<HTMLElement>('[data-hiku-working]');
const workingText = () => document.querySelector<HTMLElement>('[data-hiku-working-text]')?.textContent ?? null;
const workingStatus = () => document.querySelector<HTMLElement>('[data-hiku-working-status]');

function renderPage(path: string) {
  const client = createAppQueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/ask-hiku" element={<AskHikuPage />} />
          <Route path="/ask-hiku/:conversationId" element={<AskHikuPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  window.localStorage.clear();
  resetDigestForTests();
  role.value = 'admin';
  api.hikuListConversations.mockResolvedValue({ conversations: [summary()] });
  api.hikuGetConversation.mockResolvedValue(detail());
  api.hikuProgress.mockResolvedValue(progress);
  api.hikuHealth.mockResolvedValue(healthy);
  api.hikuEvents.mockResolvedValue({ events: [], idle: true });
});

describe('AskHikuPage: home (F1)', () => {
  it('shows the heading, the composer, the starters and the footer; a starter fills the composer', async () => {
    const { container } = renderPage('/ask-hiku');
    expect(screen.getByRole('heading', { level: 1, name: 'What do you need?' })).toBeInTheDocument();
    expect(await screen.findByText('Senior Backend Engineer screening')).toBeInTheDocument();
    // The API sends no status line yet: the list says the chat's kind.
    expect(screen.getByText('Christy', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('Today')).toBeInTheDocument();
    expect(screen.getByText(HIKU_COPY.footer)).toBeInTheDocument();
    // The companion's four starters (R68); Lexy stays one tap away through the composer's chip.
    for (const title of ['Who did Christy select today?', 'Who should I call first?', 'Create a screening agent from a JD', 'How are my agents doing this week?']) {
      expect(screen.getByRole('button', { name: new RegExp(title.replace('?', '\\?')) })).toBeInTheDocument();
    }
    expect(screen.getByRole('textbox', { name: 'Message to Hiku' })).toHaveAttribute('placeholder', 'Ask about candidates, agents or calls…');
    await userEvent.click(screen.getByRole('button', { name: /Create a screening agent from a JD/ }));
    expect(screen.getByRole('textbox', { name: 'Message to Hiku' })).toHaveValue('Create a screening agent for ');
    expect(screen.getByRole('button', { name: 'Christy · TA screening' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Lexy · AI screening' }));
    expect(screen.getByRole('button', { name: 'Lexy · AI screening' })).toHaveAttribute('aria-pressed', 'true');
    expect(document.body.textContent).not.toMatch(/AI interview|test call/i);
    await expect(container).toHaveNoViolations();
    expect(api.hikuGetConversation).not.toHaveBeenCalled();
    expect(api.hikuEvents).not.toHaveBeenCalled();
  });

  it('the first message makes the chat with the chosen kind, sends it and opens the chat', async () => {
    api.hikuCreateConversation.mockResolvedValue({ conversation: summary({ id: CID, title: 'New chat' }) });
    api.hikuSendMessage.mockResolvedValue({ status: 'queued', duplicate: false, turn_id: 't9', message: { id: 'm1', seq: 1 } });
    renderPage('/ask-hiku');
    await userEvent.click(screen.getByRole('button', { name: 'Christy · TA screening' }));
    await userEvent.type(screen.getByRole('textbox'), 'Backend role{Enter}');
    await waitFor(() => expect(api.hikuCreateConversation).toHaveBeenCalledWith({ kind: 'setup_christy' }));
    const [, body] = api.hikuSendMessage.mock.calls[0];
    expect(body.text).toBe('Backend role');
    expect(body.client_message_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeInTheDocument();
  });
});

describe('AskHikuPage: making a chat fails', () => {
  it('too many chats: the server words; anything else: the plain sentence', async () => {
    api.hikuCreateConversation
      .mockRejectedValueOnce(new ApiError('You have a lot of open chats. Delete one or reuse one before starting another.', 409, 'too_many_conversations'))
      .mockRejectedValueOnce(new ApiError('500 Internal Server Error', 500));
    renderPage('/ask-hiku');
    await userEvent.type(screen.getByRole('textbox'), 'One more{Enter}');
    expect(await screen.findByText('You have a lot of open chats. Delete one or reuse one before starting another.')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), '{Enter}');
    expect(await screen.findByText(HIKU_COPY.createFailed)).toBeInTheDocument();
  });

  it('odd characters: the plain invalid-request sentence', async () => {
    api.hikuCreateConversation.mockRejectedValueOnce(new ApiError('400 Bad Request', 400, 'invalid_request'));
    renderPage('/ask-hiku');
    await userEvent.type(screen.getByRole('textbox'), 'x{Enter}');
    expect(await screen.findByText(HIKU_COPY.invalidRequest)).toBeInTheDocument();
  });
});

describe('AskHikuPage: a chat (F2, F3)', () => {
  it('idle chat: three reads plus health, named messages in a polite log, progress, and no polling', async () => {
    const { container } = renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeInTheDocument();
    const log = screen.getByRole('log', { name: 'Conversation with Hiku' });
    expect(log).toHaveAttribute('aria-live', 'polite');
    expect(log).toHaveAttribute('aria-relevant', 'additions');
    expect(within(log).getAllByRole('article', { name: 'You said' })).toHaveLength(1);
    expect(within(log).getByRole('article', { name: 'Hiku said' })).toHaveTextContent('Cold call?');
    expect(screen.getByText('Christy · TA screening', { selector: 'p' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open in Agents' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Setup progress' }));
    const nav = await screen.findByRole('navigation', { name: 'Setup progress' });
    expect(within(nav).getByText('Scorecard').closest('li')).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByText('Go live in Ashby').closest('li')).not.toHaveAttribute('aria-current');
    expect(screen.getByText('12:04')).toBeInTheDocument();
    expect(screen.getByText(HIKU_COPY.actionLogFooter)).toBeInTheDocument();
    expect(api.hikuGetConversation).toHaveBeenCalledTimes(1);
    expect(api.hikuProgress).toHaveBeenCalledTimes(1);
    expect(api.hikuListConversations).toHaveBeenCalledTimes(1);
    expect(api.hikuEvents).not.toHaveBeenCalled();
    await expect(container).toHaveNoViolations();
  });

  it('a send shows at once; a failed send is retried under the SAME client id; the poll runs until turn_end', async () => {
    let releaseEvents: (r: HikuEventsResponse) => void = () => {};
    api.hikuSendMessage
      .mockRejectedValueOnce(new ApiError('Could not reach the server.', 0))
      .mockResolvedValueOnce({ status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm3', seq: 3 } });
    api.hikuEvents
      .mockResolvedValueOnce({ events: [{ type: 'status', status: { kind: 'thinking' } }] })
      .mockImplementationOnce(() => new Promise((resolve) => (releaseEvents = resolve)));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
    const box = screen.getByRole('textbox');
    await userEvent.type(box, 'Cold call.{Enter}');
    expect(box).toHaveValue('');
    expect(await screen.findByText(/Not sent\./)).toBeInTheDocument();
    expect(screen.getByText('Cold call.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.hikuSendMessage).toHaveBeenCalledTimes(2));
    expect(api.hikuSendMessage.mock.calls[1][1].client_message_id).toBe(api.hikuSendMessage.mock.calls[0][1].client_message_id);
    // Queued: the poll starts, the working row is up and the status region says it once.
    await waitFor(() => expect(api.hikuEvents).toHaveBeenCalledTimes(1));
    expect(api.hikuEvents.mock.calls[0][1]).toBe(3);
    await waitFor(() => expect(workingRow()).not.toBeNull());
    expect(workingStatus()).toHaveTextContent(HIKU_COPY.working);
    expect(screen.getAllByText('Cold call.')).toHaveLength(1);
    await waitFor(() => expect(api.hikuEvents).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    await act(async () => {
      releaseEvents({
        events: [
          { type: 'message', message: message(4, { body: 'Got it. Which **Ashby job**?' }) },
          { type: 'turn_end', turn_id: 't2', state: 'done' },
        ],
      });
    });
    expect(await screen.findByText('Ashby job')).toBeInTheDocument();
    await waitFor(() => expect(api.hikuProgress).toHaveBeenCalledTimes(2));
    expect(workingRow()).toBeNull();
    expect(workingStatus()).toHaveTextContent('');
    await new Promise((r) => setTimeout(r, 2_100));
    expect(api.hikuEvents).toHaveBeenCalledTimes(2);
  }, 15_000);

  const pendingCard = (over: Record<string, unknown> = {}) => ({
    id: 'a1', tool: 'ashby.enable_mapping', label: 'Go live', state: 'pending' as const,
    preview: { title: 'Ready to go live', facts: [{ label: 'Ashby job', value: 'Senior Backend Engineer' }] },
    preview_hash: 'ph-1', expires_at: new Date(Date.now() + 600_000).toISOString(), ...over,
  });
  const withCard = () =>
    detail({
      messages: [message(1, { kind: 'card', body: null, card: pendingCard() })],
      turn: { id: 't1', state: 'awaiting_confirmation', status: null },
      pending_action: pendingCard(),
      last_seq: 1,
    });

  it('a pending card: the note under the composer, no status line; confirm sends only the preview hash and the confirmation turn reports', async () => {
    api.hikuGetConversation.mockResolvedValue(withCard());
    api.hikuConfirmAction.mockResolvedValue({
      data: { action_id: 'a1', status: 'executed', code: null, verification: null, new_action_id: null, confirmation_turn_id: 't-confirm' },
    });
    api.hikuEvents.mockResolvedValueOnce({
      events: [
        { type: 'message', message: message(2, { body: 'It is live now.', turn_id: 't-confirm' }) },
        { type: 'turn_end', turn_id: 't-confirm', state: 'done' },
      ],
    });
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText(HIKU_COPY.pendingCardNote)).toBeInTheDocument();
    expect(workingRow()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(api.hikuConfirmAction).toHaveBeenCalledWith('a1', { preview_hash: 'ph-1' });
    expect(await screen.findByText(HIKU_COPY.cardExecuted)).toBeInTheDocument();
    expect(await screen.findByText('It is live now.')).toBeInTheDocument();
    expect(api.hikuEvents.mock.calls[0][1]).toBe(1);
    expect(screen.queryByText(HIKU_COPY.pendingCardNote)).toBeNull();
  });

  /**
   * After a send the composer takes focus back on the next frame. A card can arrive before that frame is
   * drawn (a busy browser, an instant answer): its heading has focus by then and must keep it.
   */
  describe('focus after a send', () => {
    let frames: FrameRequestCallback[] = [];
    const runFrames = () =>
      act(() => {
        for (const frame of frames.splice(0)) frame(0);
      });
    beforeEach(() => {
      frames = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => frames.push(frame));
    });
    afterEach(() => vi.restoreAllMocks());

    const cardEvents: HikuEventsResponse = {
      events: [
        { type: 'message', message: message(4, { kind: 'card', body: null, card: pendingCard(), turn_id: 't2' }) },
        { type: 'turn_end', turn_id: 't2', state: 'awaiting_confirmation' },
      ],
    };

    it('a card that arrives before the frame keeps focus on its heading', async () => {
      api.hikuSendMessage.mockResolvedValueOnce({ status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm3', seq: 3 } });
      api.hikuEvents.mockResolvedValueOnce(cardEvents);
      renderPage(`/ask-hiku/${CID}`);
      await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
      const box = screen.getByRole('textbox');
      await userEvent.type(box, 'Go live.{Enter}');
      const heading = await screen.findByRole('heading', { level: 3, name: 'Ready to go live' });
      await waitFor(() => expect(heading).toHaveFocus());
      expect(frames.length).toBeGreaterThan(0);
      await runFrames();
      expect(heading).toHaveFocus();
    });

    it('the frame first, then the card: the heading takes focus from the composer', async () => {
      let releaseEvents: (r: HikuEventsResponse) => void = () => {};
      api.hikuSendMessage.mockResolvedValueOnce({ status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm3', seq: 3 } });
      api.hikuEvents.mockImplementationOnce(() => new Promise((resolve) => (releaseEvents = resolve)));
      renderPage(`/ask-hiku/${CID}`);
      await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
      const box = screen.getByRole('textbox');
      await userEvent.type(box, 'Go live.');
      await userEvent.click(screen.getByRole('button', { name: HIKU_COPY.send }));
      await waitFor(() => expect(api.hikuEvents).toHaveBeenCalledTimes(1));
      expect(box).not.toHaveFocus();
      await runFrames();
      expect(box).toHaveFocus();
      await act(async () => releaseEvents(cardEvents));
      const heading = await screen.findByRole('heading', { level: 3, name: 'Ready to go live' });
      await waitFor(() => expect(heading).toHaveFocus());
    });

    it('no card: a press on the Send button puts focus back in the composer', async () => {
      let releaseEvents: (r: HikuEventsResponse) => void = () => {};
      api.hikuSendMessage.mockResolvedValueOnce({ status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm3', seq: 3 } });
      api.hikuEvents.mockImplementationOnce(() => new Promise((resolve) => (releaseEvents = resolve)));
      renderPage(`/ask-hiku/${CID}`);
      await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
      const box = screen.getByRole('textbox');
      await userEvent.type(box, 'Cold call.');
      await userEvent.click(screen.getByRole('button', { name: HIKU_COPY.send }));
      await waitFor(() => expect(api.hikuEvents).toHaveBeenCalledTimes(1));
      expect(box).not.toHaveFocus();
      await runFrames();
      expect(box).toHaveFocus();
      await act(async () => releaseEvents({ events: [{ type: 'turn_end', turn_id: 't2', state: 'done' }] }));
    });

    it('an older card put aside by the send takes focus for its new state, then the composer has it back', async () => {
      let releaseEvents: (r: HikuEventsResponse) => void = () => {};
      api.hikuGetConversation.mockResolvedValue(withCard());
      api.hikuSendMessage.mockResolvedValueOnce({ status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm2', seq: 2 } });
      api.hikuEvents.mockImplementationOnce(() => new Promise((resolve) => (releaseEvents = resolve)));
      renderPage(`/ask-hiku/${CID}`);
      const heading = await screen.findByRole('heading', { level: 3, name: 'Ready to go live' });
      const box = screen.getByRole('textbox');
      await userEvent.type(box, 'Not this job.{Enter}');
      // Put aside: the card says so and its heading takes focus (ConfirmCard, leaving pending).
      await waitFor(() => expect(heading).toHaveFocus());
      expect(heading.closest('[data-hiku-card="confirm"]')).not.toHaveAttribute('data-hiku-card-state', 'pending');
      await runFrames();
      expect(box).toHaveFocus();
      await act(async () => releaseEvents({ events: [{ type: 'turn_end', turn_id: 't2', state: 'done' }] }));
    });
  });

  it('200 unknown: the server sentence on the card, no buttons, and the poll settles it to executed', async () => {
    const sentence = "I couldn't tell yet whether that went through. I'll check before doing anything else.";
    api.hikuGetConversation.mockResolvedValue(withCard());
    api.hikuConfirmAction.mockResolvedValue({
      data: { action_id: 'a1', status: 'unknown', code: 'outcome_unknown', verification: null, new_action_id: null, confirmation_turn_id: 't-confirm', message: sentence },
    });
    let settle: (r: unknown) => void = () => {};
    api.hikuEvents.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    const card = screen.getByRole('region', { name: 'Ready to go live' });
    expect(await within(card).findByText(sentence)).toBeInTheDocument();
    expect(within(card).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(api.hikuEvents).toHaveBeenCalledTimes(1));
    await act(async () => {
      settle({
        events: [
          { type: 'message', message: message(2, { kind: 'card', body: null, card: pendingCard({ state: 'executed' }), turn_id: 't-confirm' }) },
          { type: 'turn_end', turn_id: 't-confirm', state: 'done' },
        ],
      });
    });
    expect(await within(card).findByText(HIKU_COPY.cardExecuted)).toBeInTheDocument();
  });

  it('200 already_done: "Already done." with the server sentence, no buttons; the turn\'s failed card does not undo it', async () => {
    // The first read has the pending card; any later read is the server's: the card failed, a closing notice.
    api.hikuGetConversation.mockResolvedValueOnce(withCard()).mockResolvedValue(
      detail({
        messages: [
          message(1, { kind: 'card', body: null, card: pendingCard({ state: 'failed' }) }),
          message(3, { kind: 'notice', author: 'system', body: GO_LIVE.alreadyLive, turn_id: 't-confirm' }),
        ],
        pending_action: null,
        last_seq: 3,
      }),
    );
    api.hikuConfirmAction.mockResolvedValue({
      data: { action_id: 'a1', status: 'already_done', code: 'already_live', verification: null, new_action_id: null, confirmation_turn_id: 't-confirm', message: null },
    });
    api.hikuEvents.mockResolvedValueOnce({
      events: [
        // The server closes the turn with the guard's sentence as a notice (and stores the action as failed).
        { type: 'message', message: message(3, { kind: 'notice', author: 'system', body: GO_LIVE.alreadyLive, turn_id: 't-confirm' }) },
        { type: 'turn_end', turn_id: 't-confirm', state: 'done' },
      ],
    });
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    const card = screen.getByRole('region', { name: 'Ready to go live' });
    expect(await within(card).findByRole('status')).toHaveTextContent(`Already done. ${GO_LIVE.alreadyLive}`);
    expect(within(card).queryByRole('button')).toBeNull();
    await waitFor(() => expect(api.hikuEvents).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByText(GO_LIVE.alreadyLive, { exact: false }).length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(api.hikuGetConversation.mock.calls.length).toBeGreaterThanOrEqual(1));
    expect(within(card).getByRole('status')).toHaveTextContent('Already done.');
    expect(within(card).queryByText(HIKU_COPY.cardFailed)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('500 hiku_error on a confirm: it may have run, so the line says check first; one read puts the card back in its server state', async () => {
    api.hikuGetConversation.mockResolvedValue(withCard());
    api.hikuConfirmAction.mockRejectedValue(new ApiError('500 Internal Server Error', 500, 'hiku_error'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_COPY.cardHikuErrorConfirm);
    await waitFor(() => expect(api.hikuGetConversation).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Go live' })).toBeInTheDocument();
  });

  it('an unresolved notice is shown as the server wrote it, with a link that takes focus to its card', async () => {
    const words = 'I still can\'t confirm whether Go live went through. Check Ashby Live Jobs before asking me again.';
    api.hikuGetConversation.mockResolvedValue(
      detail({
        messages: [
          message(1, { kind: 'card', body: null, card: pendingCard({ state: 'unknown' }) }),
          message(2, { kind: 'notice', body: words, card: { type: 'unresolved', pending_action_id: 'a1' } }),
          message(3, { kind: 'notice', body: words, card: { type: 'unresolved', pending_action_id: 'gone' } }),
        ],
        last_seq: 3,
      }),
    );
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findAllByText(words)).toHaveLength(2);
    const links = screen.getAllByRole('link', { name: HIKU_COPY.goToCard });
    expect(links).toHaveLength(1);
    await userEvent.click(links[0]);
    expect(screen.getByRole('heading', { name: 'Ready to go live' })).toHaveFocus();
    expect(screen.getByRole('region', { name: 'Ready to go live' })).toHaveTextContent(HIKU_COPY.cardUnknown);
  });

  it('superseded with no confirmation turn: the chat is read once and the fresh card appears', async () => {
    api.hikuGetConversation.mockResolvedValueOnce(withCard()).mockResolvedValueOnce(
      detail({
        messages: [
          message(1, { kind: 'card', body: null, card: pendingCard({ state: 'superseded' }) }),
          message(2, { kind: 'card', body: null, card: pendingCard({ id: 'a2', preview_hash: 'ph-2', preview: { title: 'Ready to go live (again)', facts: [] } }) }),
        ],
        turn: { id: 't1', state: 'awaiting_confirmation', status: null },
        pending_action: pendingCard({ id: 'a2', preview_hash: 'ph-2' }),
        last_seq: 2,
      }),
    );
    api.hikuConfirmAction.mockResolvedValue({
      data: { action_id: 'a1', status: 'superseded', code: null, verification: null, new_action_id: 'a2', confirmation_turn_id: null },
    });
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    expect(await screen.findByText(HIKU_COPY.cardSuperseded)).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Ready to go live (again)' })).toBeInTheDocument();
    expect(api.hikuGetConversation).toHaveBeenCalledTimes(2);
  });

  it('a send that is refused leaves the pending card as it was (buttons and all)', async () => {
    api.hikuGetConversation.mockResolvedValue(withCard());
    api.hikuSendMessage.mockRejectedValue(new ApiError('409 Conflict', 409, 'busy_conversation'));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('button', { name: 'Go live' });
    await userEvent.type(screen.getByRole('textbox'), 'Wait{Enter}');
    expect(await screen.findByText(/Not sent\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    expect(screen.queryByText(HIKU_COPY.cardDeclinedByMessage)).toBeNull();
  });

  it('a send that is taken puts the card aside (and a later read agrees)', async () => {
    api.hikuGetConversation.mockResolvedValueOnce(withCard()).mockResolvedValue(
      detail({
        messages: [message(1, { kind: 'card', body: null, card: pendingCard({ state: 'declined' }) })],
        turn: { id: 't5', state: 'done', status: null },
        pending_action: null,
        last_seq: 5,
      }),
    );
    api.hikuSendMessage.mockResolvedValue({ status: 'queued', duplicate: false, turn_id: 't5', message: { id: 'm5', seq: 5 } });
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('button', { name: 'Go live' });
    await userEvent.type(screen.getByRole('textbox'), 'Change the opener first{Enter}');
    expect(await screen.findByText(HIKU_COPY.cardDeclinedByMessage)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Go live' })).toBeNull();
  });

  it('no answer to a confirm: says so and reads the chat once to show the truth', async () => {
    api.hikuGetConversation.mockResolvedValue(withCard());
    api.hikuConfirmAction.mockRejectedValue(new ApiError('Could not reach the server.', 0));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    expect(await screen.findByText(HIKU_COPY.cardUnreachable)).toBeInTheDocument();
    await waitFor(() => expect(api.hikuGetConversation).toHaveBeenCalledTimes(2));
  });

  it('delete: the header menu, the plain confirm step, and the chat leaves the list', async () => {
    api.hikuDeleteConversation.mockResolvedValue(undefined);
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: /^More actions for Senior Backend Engineer screening/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete chat' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this chat?' });
    expect(within(dialog).getByText(HIKU_COPY.deleteBody)).toBeInTheDocument();
    expect(HIKU_COPY.deleteBody).toContain("Your messages and Hiku's replies are kept for the audit record.");
    const readsBefore = [api.hikuGetConversation.mock.calls.length, api.hikuProgress.mock.calls.length, api.hikuEvents.mock.calls.length];
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete chat' }));
    expect(api.hikuDeleteConversation).toHaveBeenCalledWith(CID);
    expect(await screen.findByRole('heading', { level: 1, name: 'What do you need?' })).toBeInTheDocument();
    // After the delete the page asks for nothing of that chat (a read would be a 404 in the console).
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect([api.hikuGetConversation.mock.calls.length, api.hikuProgress.mock.calls.length, api.hikuEvents.mock.calls.length]).toEqual(readsBefore);
    expect(screen.queryByRole('link', { name: /Senior Backend Engineer screening/ })).toBeNull();
    expect(document.querySelector('[data-hiku-action-status]')).toHaveTextContent(HIKU_COPY.chatDeleted);
  });

  it('delete refused while a reply runs or a card waits: the server words in the dialog', async () => {
    api.hikuDeleteConversation.mockRejectedValue(new ApiError("I'm still working on your last message in this chat. Give me a moment.", 409, 'busy_conversation'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: /^More actions for/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete chat' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this chat?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete chat' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent("I'm still working on your last message in this chat.");
    // The chat is still there, and Cancel closes the dialog.
    expect(screen.getByRole('link', { name: /Senior Backend Engineer screening/ })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('an error reply shows the server sentence with Retry, which sends the last message again', async () => {
    api.hikuGetConversation.mockResolvedValue(
      detail({
        messages: [message(1, { author: 'user', body: 'Hi' }), message(2, { kind: 'error', body: HIKU_COPY.wentWrong })],
        turn: { id: 't1', state: 'failed', status: null },
      }),
    );
    api.hikuSendMessage.mockResolvedValue({ status: 'duplicate', duplicate: true, turn_id: null, message: { id: 'm3', seq: 3 } });
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText(HIKU_COPY.wentWrong)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.hikuSendMessage).toHaveBeenCalledWith(CID, expect.objectContaining({ text: 'Hi' })));
  });
});

describe('AskHikuPage: limits and switches (design 3.3, 3.6, 8.3)', () => {
  const CASES: Array<[string, HikuHealthResponse, string]> = [
    ['daily steps used up', { ...healthy, today: { steps_used: 100, steps_limit: 100, usd_used: 1, usd_limit: 5 } }, HIKU_COPY.userDailyLimit],
    ['daily spend used up', { ...healthy, today: { steps_used: 9, steps_limit: 100, usd_used: 5, usd_limit: 5 } }, HIKU_COPY.userDailyLimit],
    // Calibration slice 2: counted in USD only, a question needs its minimum left.
    ['continuous: too little of the day left to start', { ...healthy, today: { steps_used: 3, steps_limit: null, usd_used: 4.95, usd_limit: 5, counts: 'usd_only', runs_used: 3, usd_needed_to_start: 0.1 } }, HIKU_COPY.userDailyLimit],
    ['allowance at the stop line', { ...healthy, allowance: { ...healthy.allowance, utilization: 0.95 } }, HIKU_COPY.usageLimit],
    ['on overage', { ...healthy, allowance: { ...healthy.allowance, using_overage: true } }, HIKU_COPY.usageLimit],
    ['halted', { ...healthy, halted: true }, HIKU_COPY.switchedOff],
    ['sign-in expired', { ...healthy, login_state: 'expired' }, HIKU_COPY.loginExpired],
    ['model unavailable', { ...healthy, login_state: 'model_unavailable' }, HIKU_COPY.modelUnavailable],
  ];
  for (const [name, health, text] of CASES) {
    it(`${name}: the sentence shows and the composer is off`, async () => {
      api.hikuHealth.mockResolvedValue(health);
      renderPage(`/ask-hiku/${CID}`);
      const box = await screen.findByRole('textbox');
      await waitFor(() => expect(box).toBeDisabled());
      expect(box).toHaveAccessibleDescription(text);
      // Once on screen; the box keeps it only as hidden description text.
      expect(screen.getAllByText(text).filter((el) => !el.closest('.sr-only'))).toHaveLength(1);
    });
  }

  it('continuous engine: 150 runs today is no limit while USD is left (one run per question is not a step)', async () => {
    api.hikuHealth.mockResolvedValue({ ...healthy, today: { steps_used: 150, steps_limit: null, usd_used: 1, usd_limit: 5, counts: 'usd_only', runs_used: 150, usd_needed_to_start: 0.1 } });
    renderPage(`/ask-hiku/${CID}`);
    const box = await screen.findByRole('textbox');
    await new Promise((r) => setTimeout(r, 50));
    expect(box).toBeEnabled();
    expect(screen.queryByText(HIKU_COPY.userDailyLimit)).toBeNull();
  });

  it('a send refused for the limit keeps the composer off with the design sentence when the API sends no words', async () => {
    api.hikuSendMessage.mockRejectedValue(new ApiError('409 Conflict', 409, 'user_daily_limit'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.type(await screen.findByRole('textbox'), 'More{Enter}');
    await waitFor(() => expect(screen.getByRole('textbox')).toBeDisabled());
    expect(screen.getAllByText(HIKU_COPY.userDailyLimit).length).toBeGreaterThan(0);
  });

  it("a refusal's own fixed server words are shown as they are", async () => {
    api.hikuSendMessage.mockRejectedValue(new ApiError('The server says wait.', 409, 'busy_user'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.type(await screen.findByRole('textbox'), 'More{Enter}');
    expect(await screen.findByText(/The server says wait\./)).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeEnabled();
  });

  it('an unknown card kind is a neutral notice, not a crash', async () => {
    api.hikuGetConversation.mockResolvedValue(
      detail({ messages: [message(1, { kind: 'card', body: null, card: { type: 'brand_new' } as never })] }),
    );
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText(HIKU_COPY.unknownCard)).toBeInTheDocument();
  });
});

describe('AskHikuPage: job description upload and setup details (setup slice)', () => {
  const B_ID = '99999999-2222-4333-8444-555555555555';
  const file = (name: string, size: number, type: string) => {
    const f = new File(['x'], name, { type });
    Object.defineProperty(f, 'size', { value: size });
    return f;
  };
  const pick = async (f: File) => {
    const input = document.querySelector<HTMLInputElement>('input[data-hiku-attach-input]');
    if (!input) throw new Error('no file input');
    await userEvent.upload(input, f, { applyAccept: false });
  };
  const attachButton = () => screen.findByRole('button', { name: /\+ Attach a JD/ });
  const statusRegion = () => document.querySelector<HTMLElement>('[data-hiku-upload-status]');
  const attachmentMessage = (seq: number, name = 'jd.pdf') =>
    message(seq, {
      author: 'system',
      kind: 'notice',
      body: "Job description uploaded: PDF file, 1200 characters (attachment a-1). Upload job descriptions only: don't add candidate files here.",
      card: { type: 'attachment', attachment_id: `a-${seq}`, filename: name, chars: 1200, truncated: false },
    });
  /** Two chats in the list; each read answers its own chat. */
  const twoChats = () => {
    api.hikuListConversations.mockResolvedValue({
      conversations: [summary(), summary({ id: B_ID, title: 'Data Analyst screening' })],
    });
    api.hikuGetConversation.mockImplementation(async (id: string) =>
      id === B_ID ? detail({ conversation: summary({ id: B_ID, title: 'Data Analyst screening' }) }) : detail(),
    );
  };
  const openChat = async (title: string) => {
    await userEvent.click(await screen.findByRole('link', { name: new RegExp(title) }));
    await screen.findByRole('heading', { level: 1, name: title });
  };
  const pendingUpload = () => {
    let answer: (v: unknown) => void = () => {};
    let refuse: (e: unknown) => void = () => {};
    api.hikuUploadAttachment.mockImplementationOnce(
      (_id: string, _f: File, signal: AbortSignal) =>
        new Promise((resolve, reject) => {
          answer = resolve;
          refuse = reject;
          signal.addEventListener('abort', () => reject(new ApiError('aborted', 0)));
        }),
    );
    return { answer: (v: unknown) => answer(v), refuse: (e: unknown) => refuse(e) };
  };

  beforeEach(() => resetUploadsForTests());

  it('the button opens the picker; a wrong type and a file over 10 MB are refused before any request', async () => {
    renderPage(`/ask-hiku/${CID}`);
    const button = await attachButton();
    expect(button).not.toHaveAttribute('aria-disabled');
    const click = vi.spyOn(HTMLInputElement.prototype, 'click');
    await userEvent.click(button);
    expect(click).toHaveBeenCalledTimes(1);
    click.mockRestore();
    await pick(file('cv.png', 100, 'image/png'));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_UPLOAD_TEXT.unsupported);
    await pick(file('big.pdf', 10 * 1024 * 1024 + 1, 'application/pdf'));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_UPLOAD_TEXT.tooLarge);
    expect(api.hikuUploadAttachment).not.toHaveBeenCalled();
  });

  it('the server name rules are refused in the browser; an untyped .docx is sent re-labelled', async () => {
    api.hikuUploadAttachment.mockResolvedValue({ attachment: { id: 'a1', filename: 'jd.docx', chars: 10, truncated: false } });
    renderPage(`/ask-hiku/${CID}`);
    await attachButton();
    for (const name of ['jd..pdf', '.jd.pdf', 'jd.txt.pdf']) {
      await pick(file(name, 100, 'application/pdf'));
      expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_UPLOAD_TEXT.unsupported);
    }
    expect(api.hikuUploadAttachment).not.toHaveBeenCalled();
    await pick(file('jd.docx', 100, ''));
    await waitFor(() => expect(api.hikuUploadAttachment).toHaveBeenCalledTimes(1));
    const sent = api.hikuUploadAttachment.mock.calls[0][1] as File;
    expect(sent.name).toBe('jd.docx');
    expect(sent.type).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  });

  it('the same wrong file twice is a new alert each time (announced again)', async () => {
    renderPage(`/ask-hiku/${CID}`);
    await attachButton();
    await pick(file('cv.png', 100, 'image/png'));
    const first = await screen.findByRole('alert');
    await pick(file('cv.png', 100, 'image/png'));
    await waitFor(() => expect(screen.getByRole('alert')).not.toBe(first));
    expect(screen.getByRole('alert')).toHaveTextContent(HIKU_UPLOAD_TEXT.unsupported);
  });

  const CODES: Array<[string, ApiError, string]> = [
    ['limit', new ApiError('x', 409, 'attachment_limit'), HIKU_UPLOAD_TEXT.tooMany],
    ['too large', new ApiError('x', 413, 'file_too_large'), HIKU_UPLOAD_TEXT.tooLarge],
    ['invalid', new ApiError('x', 400, 'invalid_request'), HIKU_UPLOAD_TEXT.unsupported],
    ['unsupported', new ApiError('x', 422, 'unsupported_file'), HIKU_UPLOAD_TEXT.unsupported],
    ['infected', Object.assign(new ApiError('x', 422, 'not_clean'), { reason: 'infected' }), HIKU_UPLOAD_TEXT.infected],
    ['not scanned', Object.assign(new ApiError('x', 422, 'not_clean'), { reason: 'scanner_timeout' }), HIKU_UPLOAD_TEXT.notScanned],
    ['unreadable', new ApiError('x', 422, 'unreadable_file'), HIKU_UPLOAD_TEXT.unreadable],
    ['rate limited', new ApiError('Too many requests. Please try again later.', 429), HIKU_UPLOAD_TEXT.tooManyRequests],
    ['not found (Hiku off)', new ApiError('x', 404, 'not_found'), HIKU_UPLOAD_TEXT.unavailable],
    ['no answer', new ApiError('Could not reach the server.', 0), HIKU_UPLOAD_TEXT.failed],
  ];
  for (const [name, error, sentence] of CODES) {
    it(`server refusal (${name}): its fixed sentence in an alert above the composer`, async () => {
      api.hikuUploadAttachment.mockRejectedValue(error);
      renderPage(`/ask-hiku/${CID}`);
      await attachButton();
      await pick(file('jd.pdf', 2_000, 'application/pdf'));
      expect(await screen.findByRole('alert')).toHaveTextContent(sentence);
      expect(api.hikuUploadAttachment).toHaveBeenCalledTimes(1);
    });
  }

  it('uploading: the mounted status region fills, focus goes to Cancel, then Uploaded {name}. and focus back on Attach', async () => {
    const upload = pendingUpload();
    renderPage(`/ask-hiku/${CID}`);
    const button = await attachButton();
    const region = statusRegion();
    expect(region).not.toBeNull();
    expect(region).toHaveTextContent('');
    button.focus();
    await pick(file('Senior Backend JD.pdf', 2_000, 'application/pdf'));
    const cancel = await screen.findByRole('button', { name: 'Cancel upload' });
    expect(statusRegion()).toBe(region);
    expect(region).toHaveTextContent('Uploading Senior Backend JD.pdf…');
    await waitFor(() => expect(cancel).toHaveFocus());
    const [, , signal] = api.hikuUploadAttachment.mock.calls[0];
    expect(signal).toBeInstanceOf(AbortSignal);
    await act(async () => upload.answer({ attachment: { id: 'a1', filename: 'Senior Backend JD.pdf', chars: 1200, truncated: false } }));
    expect(statusRegion()).toBe(region);
    await waitFor(() => expect(region).toHaveTextContent('Uploaded Senior Backend JD.pdf.'));
    await waitFor(() => expect(screen.getByRole('button', { name: /\+ Attach a JD/ })).toHaveFocus());
    await waitFor(() => expect(api.hikuGetConversation).toHaveBeenCalledTimes(2));
    expect(api.hikuProgress).toHaveBeenCalledTimes(2);
  });

  it('a person who moved on keeps focus when the upload ends', async () => {
    const upload = pendingUpload();
    renderPage(`/ask-hiku/${CID}`);
    await attachButton();
    await pick(file('jd.pdf', 2_000, 'application/pdf'));
    await screen.findByRole('button', { name: 'Cancel upload' });
    const search = screen.getByRole('searchbox', { name: 'Search chats' });
    search.focus();
    await act(async () => upload.answer({ attachment: { id: 'a1', filename: 'jd.pdf', chars: 1, truncated: false } }));
    await screen.findByRole('button', { name: /\+ Attach a JD/ });
    expect(search).toHaveFocus();
  });

  it('Cancel aborts, says nothing went wrong, and reads the chat and its progress again', async () => {
    pendingUpload();
    renderPage(`/ask-hiku/${CID}`);
    await attachButton();
    await pick(file('jd.txt', 200, 'text/plain'));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel upload' }));
    expect(await screen.findByRole('button', { name: /\+ Attach a JD/ })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(api.hikuGetConversation).toHaveBeenCalledTimes(2));
    expect(api.hikuProgress).toHaveBeenCalledTimes(2);
  });

  it('per chat: A uploading, open B: B can attach and shows nothing of A; back to A shows A still uploading', async () => {
    twoChats();
    const upload = pendingUpload();
    renderPage(`/ask-hiku/${CID}`);
    await attachButton();
    await pick(file('a.pdf', 100, 'application/pdf'));
    await screen.findByRole('button', { name: 'Cancel upload' });
    await openChat('Data Analyst screening');
    const inB = await attachButton();
    expect(inB).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByRole('button', { name: 'Cancel upload' })).toBeNull();
    expect(statusRegion()).toHaveTextContent('');
    // B starts its own upload; A's request is untouched.
    api.hikuUploadAttachment.mockResolvedValueOnce({ attachment: { id: 'b1', filename: 'b.pdf', chars: 1, truncated: false } });
    await pick(file('b.pdf', 100, 'application/pdf'));
    await waitFor(() => expect(api.hikuUploadAttachment).toHaveBeenCalledTimes(2));
    expect(api.hikuUploadAttachment.mock.calls[1][0]).toBe(B_ID);
    expect((api.hikuUploadAttachment.mock.calls[0][2] as AbortSignal).aborted).toBe(false);
    await openChat('Senior Backend Engineer screening');
    expect(await screen.findByRole('button', { name: 'Cancel upload' })).toBeInTheDocument();
    expect(statusRegion()).toHaveTextContent('Uploading a.pdf…');
    await act(async () => upload.answer({ attachment: { id: 'a1', filename: 'a.pdf', chars: 1, truncated: false } }));
  });

  it("per chat: A's 409 arrives while B is open: B shows no alert; A shows it when opened again", async () => {
    twoChats();
    const upload = pendingUpload();
    renderPage(`/ask-hiku/${CID}`);
    await attachButton();
    await pick(file('a.pdf', 100, 'application/pdf'));
    await screen.findByRole('button', { name: 'Cancel upload' });
    await openChat('Data Analyst screening');
    await act(async () => upload.refuse(new ApiError('x', 409, 'attachment_limit')));
    expect(screen.queryByRole('alert')).toBeNull();
    await openChat('Senior Backend Engineer screening');
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_UPLOAD_TEXT.tooMany);
  });

  it('per chat: A uploading, then home, then B: neither shows A\'s upload', async () => {
    twoChats();
    pendingUpload();
    renderPage(`/ask-hiku/${CID}`);
    await attachButton();
    await pick(file('a.pdf', 100, 'application/pdf'));
    await screen.findByRole('button', { name: 'Cancel upload' });
    await userEvent.click(screen.getByRole('button', { name: HIKU_COPY.newChat }));
    await screen.findByRole('heading', { level: 1, name: 'What do you need?' });
    expect(screen.queryByRole('button', { name: 'Cancel upload' })).toBeNull();
    await openChat('Data Analyst screening');
    expect(screen.queryByRole('button', { name: 'Cancel upload' })).toBeNull();
    expect(await attachButton()).not.toHaveAttribute('aria-disabled');
  });

  it("per chat: a pre-check refusal in A is not shown in B", async () => {
    twoChats();
    renderPage(`/ask-hiku/${CID}`);
    await attachButton();
    await pick(file('cv.png', 100, 'image/png'));
    await screen.findByRole('alert');
    await openChat('Data Analyst screening');
    expect(screen.queryByRole('alert')).toBeNull();
    await openChat('Senior Backend Engineer screening');
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_UPLOAD_TEXT.unsupported);
  });

  it('off at 3 files, while a reply runs, and while Hiku is blocked (its own sentence); off never opens the picker', async () => {
    api.hikuGetConversation.mockResolvedValueOnce(detail({ messages: [attachmentMessage(1), attachmentMessage(2), attachmentMessage(3)], last_seq: 3 }));
    const first = renderPage(`/ask-hiku/${CID}`);
    const atCap = await attachButton();
    await waitFor(() => expect(atCap).toHaveAttribute('aria-disabled', 'true'));
    expect(atCap).toHaveAccessibleDescription(HIKU_UPLOAD_TEXT.tooMany);
    const click = vi.spyOn(HTMLInputElement.prototype, 'click');
    await userEvent.click(atCap);
    expect(click).not.toHaveBeenCalled();
    click.mockRestore();
    expect(api.hikuUploadAttachment).not.toHaveBeenCalled();
    first.unmount();

    api.hikuHealth.mockResolvedValueOnce({ ...healthy, halted: true });
    const third = renderPage(`/ask-hiku/${CID}`);
    const blocked = await attachButton();
    await waitFor(() => expect(blocked).toHaveAccessibleDescription(HIKU_COPY.switchedOff));
    third.unmount();

    api.hikuGetConversation.mockResolvedValueOnce(detail({ turn: { id: 't9', state: 'running', status: { kind: 'thinking' } } }));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    renderPage(`/ask-hiku/${CID}`);
    const running = await attachButton();
    await waitFor(() => expect(running).toHaveAccessibleDescription(HIKU_UPLOAD_TEXT.waitForReply));
  });

  it('the attachment notice: a hostile name and a 120-character name are text; size and the cut line from the card', async () => {
    const hostile = '<img src=x onerror=alert(1)>.pdf';
    const long = `${'a'.repeat(116)}.pdf`;
    api.hikuGetConversation.mockResolvedValue(
      detail({
        messages: [
          attachmentMessage(1, hostile),
          message(2, {
            author: 'system', kind: 'notice', body: 'Job description uploaded: text file, 100000 characters (attachment a-2). Only the first 100,000 characters were kept.',
            card: { type: 'attachment', attachment_id: 'a-2', filename: long, chars: 100000, truncated: true },
          }),
        ],
        last_seq: 2,
      }),
    );
    const { container } = renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText(hostile)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    const longName = screen.getByText(long);
    expect(longName).toHaveAttribute('title', long);
    expect(screen.getByText('1,200 characters')).toBeInTheDocument();
    expect(screen.getByText('100,000 characters · first 100,000 characters kept')).toBeInTheDocument();
    expect(screen.getAllByText(/Job description uploaded:/)).toHaveLength(2);
  });

  it('the rail shows the server step lines (only what progress.ts can send); one Open in Agents (the header); the list uses the status line', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ role_id: 'role-9' }) }));
    api.hikuProgress.mockResolvedValue({
      ...progress,
      progress: { role_and_jd: 'done', questions: 'done', scorecard: 'not_started', test_call: 'unknown', go_live: 'unknown' },
      // progress.ts: no line for a done role_and_jd; "N saved"; "Default scorecard" with no metrics.
      progress_detail: { role_and_jd: null, questions: '7 saved', scorecard: 'Default scorecard', test_call: null, go_live: null },
      role_id: 'role-9',
    });
    api.hikuListConversations.mockResolvedValue({ conversations: [summary({ status_line: 'Agent saved · default scorecard' })] });
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Setup progress' }));
    const nav = await screen.findByRole('navigation', { name: 'Setup progress' });
    expect(within(nav).getByText('7 saved')).toBeInTheDocument();
    expect(within(nav).getByText('Default scorecard')).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Open in Agents' })).toBeNull();
    expect(screen.getAllByRole('link', { name: 'Open in Agents' })).toHaveLength(1);
    expect(screen.getByText('Agent saved · default scorecard')).toBeInTheDocument();
  });

  it('a done scorecard shows "N metrics"; a missing agent shows "Agent not found" and no Open in Agents', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ role_id: 'role-gone', status_line: 'Agent not found' }) }));
    api.hikuProgress.mockResolvedValue({
      ...progress,
      progress: { role_and_jd: 'not_started', questions: 'not_started', scorecard: 'not_started', test_call: 'unknown', go_live: 'unknown' },
      progress_detail: { role_and_jd: 'Agent not found', questions: null, scorecard: null, test_call: null, go_live: null },
      role_id: 'role-gone',
    });
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Setup progress' }));
    const nav = await screen.findByRole('navigation', { name: 'Setup progress' });
    expect(within(nav).getByText('Agent not found')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open in Agents' })).toBeNull();
  });

  it('without the new fields: no step lines, no Open in Agents, the kind as the list line', async () => {
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Setup progress' }));
    const nav = await screen.findByRole('navigation', { name: 'Setup progress' });
    expect(within(nav).queryByText('7 saved')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open in Agents' })).toBeNull();
    expect(screen.getByText('Christy', { exact: true })).toBeInTheDocument();
  });
});

describe('AskHikuPage: the morning digest (reports slice)', () => {
  const openMenu = async () => userEvent.click(await screen.findByRole('button', { name: /^More actions for Senior Backend Engineer screening/ }));
  const status = () => document.querySelector('[data-hiku-digest-status]') as HTMLElement;
  beforeEach(() => {
    api.hikuHealth.mockResolvedValue({ ...healthy, digest_available: true });
  });

  it('only when health says the digest exists here', async () => {
    api.hikuHealth.mockResolvedValue(healthy);
    renderPage(`/ask-hiku/${CID}`);
    await openMenu();
    expect(await screen.findByRole('menuitem', { name: 'Delete chat' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull();
  });

  it('off by default; switching it on saves it, says so, shows the server answer and asks for today\'s digest once', async () => {
    api.hikuDigestOptIn.mockResolvedValue({ conversation_id: CID, digest_opt_in: true });
    api.hikuDigest.mockResolvedValue({ posted: true, message: { seq: 3 } });
    api.hikuGetConversation.mockResolvedValueOnce(detail()).mockResolvedValue(detail({ conversation: summary({ digest_opt_in: true }) }));
    renderPage(`/ask-hiku/${CID}`);
    await openMenu();
    const item = await screen.findByRole('menuitemcheckbox', { name: 'Morning digest' });
    expect(item).toHaveAttribute('aria-checked', 'false');
    expect(api.hikuDigest).not.toHaveBeenCalled();
    await userEvent.click(item);
    expect(api.hikuDigestOptIn).toHaveBeenCalledWith(CID, true);
    await waitFor(() => expect(status()).toHaveTextContent('Morning digest on.'));
    expect(status()).toHaveAttribute('role', 'status');
    await waitFor(() => expect(api.hikuDigest).toHaveBeenCalledTimes(1));
    // A posted digest is a new message: the chat is read again to show it.
    await waitFor(() => expect(api.hikuGetConversation).toHaveBeenCalledTimes(2));
    await openMenu();
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Morning digest' })).toHaveAttribute('aria-checked', 'true');
    expect(api.hikuDigest).toHaveBeenCalledTimes(1);
  });

  it('the server value is the truth: a chat read with it on shows on, and switching off writes the answer into the held chat', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ digest_opt_in: true }) }));
    api.hikuDigest.mockResolvedValue({ posted: false, reason: 'not_due' });
    api.hikuDigestOptIn.mockResolvedValue({ conversation_id: CID, digest_opt_in: false });
    const { client } = renderPage(`/ask-hiku/${CID}`);
    await openMenu();
    const item = await screen.findByRole('menuitemcheckbox', { name: 'Morning digest' });
    expect(item).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(item);
    expect(api.hikuDigestOptIn).toHaveBeenCalledWith(CID, false);
    await waitFor(() => expect(status()).toHaveTextContent('Morning digest off.'));
    await openMenu();
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Morning digest' })).toHaveAttribute('aria-checked', 'false');
    const held = client.getQueryCache().getAll().map((q) => q.state.data);
    const chat = held.map((v) => v as { conversation?: { id: string; digest_opt_in?: boolean } }).find((v) => v?.conversation?.id === CID);
    expect(chat?.conversation?.digest_opt_in).toBe(false);
    expect(Object.keys(window.localStorage).filter((k) => k.includes('opt-in'))).toEqual([]);
  });

  it('opening a chat whose switch is on asks once; posted:false is ignored; the same day it is not asked again', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ digest_opt_in: true }) }));
    api.hikuDigest.mockResolvedValue({ posted: false, reason: 'not_due' });
    const first = renderPage(`/ask-hiku/${CID}`);
    await waitFor(() => expect(api.hikuDigest).toHaveBeenCalledTimes(1));
    expect(api.hikuDigest).toHaveBeenCalledWith(CID);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.hikuGetConversation).toHaveBeenCalledTimes(1);
    first.unmount();
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText(/Two things before I draft/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(api.hikuDigest).toHaveBeenCalledTimes(1);
  });

  it('too early: posted:false is ignored and a later opening asks again', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ digest_opt_in: true }) }));
    api.hikuDigest.mockResolvedValue({ posted: false, reason: 'too_early' });
    const first = renderPage(`/ask-hiku/${CID}`);
    await waitFor(() => expect(api.hikuDigest).toHaveBeenCalledTimes(1));
    first.unmount();
    renderPage(`/ask-hiku/${CID}`);
    await waitFor(() => expect(api.hikuDigest).toHaveBeenCalledTimes(2));
  });

  it('health without the digest: nothing is asked even for a chat whose switch is on', async () => {
    api.hikuHealth.mockResolvedValue({ ...healthy, digest_available: false });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ digest_opt_in: true }) }));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText(/Two things before I draft/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(api.hikuDigest).not.toHaveBeenCalled();
  });

  for (const [name, error] of [
    ['a 404', new ApiError('not_found', 404, 'not_found')],
    ['a 500', new ApiError('500 Internal Server Error', 500, 'hiku_error')],
  ] as const) {
    it(`a save that fails (${name}) says so, leaves the switch as it was, and the switch stays for this chat`, async () => {
      api.hikuDigestOptIn.mockRejectedValue(error);
      renderPage(`/ask-hiku/${CID}`);
      await openMenu();
      await userEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Morning digest' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_COPY.digestSaveFailed);
      expect(status()).toHaveTextContent('');
      await openMenu();
      expect(await screen.findByRole('menuitemcheckbox', { name: 'Morning digest' })).toHaveAttribute('aria-checked', 'false');
    });
  }

});

describe('AskHikuPage: the working row (R70)', () => {
  it('appears under the message the moment it is sent, before the server answers, with playful words', async () => {
    let answer: (v: unknown) => void = () => {};
    api.hikuSendMessage.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
    await userEvent.type(screen.getByRole('textbox'), 'Who did Christy select today?{Enter}');
    // No server answer yet: the row is already there, hidden from screen readers, after the log.
    const row = workingRow();
    expect(row).not.toBeNull();
    expect(row).toHaveAttribute('aria-hidden', 'true');
    expect(row).toHaveAttribute('data-mode', 'words');
    const log = screen.getByRole('log');
    expect(log.contains(row)).toBe(false);
    expect(log.compareDocumentPosition(row!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(workingText()).toMatch(/…$/);
    expect(workingStatus()).toHaveTextContent(HIKU_COPY.working);
    await act(async () => answer({ status: 'queued', duplicate: false, turn_id: 't5', message: { id: 'm3', seq: 3 } }));
    expect(workingRow()).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
  });

  it('the server names the step: its label replaces the words; a narration line keeps the row under it', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ turn: { id: 't9', state: 'running', status: { kind: 'thinking' } } }));
    let release: (r: HikuEventsResponse) => void = () => {};
    api.hikuEvents
      .mockResolvedValueOnce({ events: [{ type: 'status', status: { kind: 'tool', label: 'Reading the agents' } }, { type: 'message', message: message(3, { body: 'Let me look.', turn_id: 't9' }) }] })
      .mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    renderPage(`/ask-hiku/${CID}`);
    await waitFor(() => expect(workingText()).toBe('Reading the agents'));
    expect(workingRow()).toHaveAttribute('data-mode', 'label');
    expect(await screen.findByText('Let me look.')).toBeInTheDocument();
    // The row is still under the narration line until the turn ends.
    const narration = screen.getByText('Let me look.');
    expect(narration.compareDocumentPosition(workingRow()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await waitFor(() => expect(api.hikuEvents).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    await act(async () => release({ events: [{ type: 'message', message: message(4, { body: 'Here it is.', turn_id: 't9' }) }, { type: 'turn_end', turn_id: 't9', state: 'done' }] }));
    expect(await screen.findByText('Here it is.')).toBeInTheDocument();
    expect(workingRow()).toBeNull();
  }, 10_000);

  it('a halt, pause, go-live or resume, and after an error: plain words only', async () => {
    api.hikuSendMessage.mockResolvedValue({ status: 'queued', duplicate: false, turn_id: 't6', message: { id: 'm3', seq: 3 } });
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    const first = renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
    await userEvent.type(screen.getByRole('textbox'), 'Pause the Sales job{Enter}');
    expect(workingRow()).toHaveAttribute('data-mode', 'plain');
    expect(workingText()).toBe(HIKU_COPY.workingPlain);
    first.unmount();

    api.hikuGetConversation.mockResolvedValue(
      detail({
        messages: [message(1, { author: 'user', body: 'hi' }), message(2, { kind: 'error', body: HIKU_COPY.wentWrong })],
        turn: { id: 't1', state: 'failed', status: null },
      }),
    );
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByText(HIKU_COPY.wentWrong);
    await userEvent.type(screen.getByRole('textbox'), 'again{Enter}');
    expect(workingText()).toBe(HIKU_COPY.workingPlain);
  });

  it('Confirm: plain words at once and through the confirmation turn; the card stays', async () => {
    const card = {
      id: 'a1', tool: 'ashby.enable_mapping', label: 'Go live', state: 'pending' as const,
      preview: { title: 'Ready to go live', facts: [{ label: 'Ashby job', value: 'Senior Backend Engineer' }] },
      preview_hash: 'ph-1', expires_at: new Date(Date.now() + 600_000).toISOString(),
    };
    api.hikuGetConversation.mockResolvedValue(
      detail({ messages: [message(1, { kind: 'card', body: null, card })], turn: { id: 't1', state: 'awaiting_confirmation', status: null }, pending_action: card, last_seq: 1 }),
    );
    let confirmed: (v: unknown) => void = () => {};
    api.hikuConfirmAction.mockImplementationOnce(() => new Promise((resolve) => (confirmed = resolve)));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    expect(workingRow()).toHaveAttribute('data-mode', 'plain');
    expect(workingText()).toBe(HIKU_COPY.workingConfirm);
    await act(async () =>
      confirmed({ data: { action_id: 'a1', status: 'executed', code: null, verification: null, new_action_id: null, confirmation_turn_id: 't-confirm' } }),
    );
    expect(await screen.findByText(HIKU_COPY.cardExecuted)).toBeInTheDocument();
    expect(workingText()).toBe(HIKU_COPY.workingConfirm);
    expect(screen.getByText('Ready to go live')).toBeInTheDocument();
  });

  it('Not yet: plain words, and never "Checking that it went through"', async () => {
    const card = {
      id: 'a2', tool: 'ashby.enable_mapping', label: 'Go live', state: 'pending' as const,
      preview: { title: 'Ready to go live', facts: [{ label: 'Ashby job', value: 'Senior Backend Engineer' }] },
      preview_hash: 'ph-2', expires_at: new Date(Date.now() + 600_000).toISOString(),
    };
    api.hikuGetConversation.mockResolvedValue(
      detail({ messages: [message(1, { kind: 'card', body: null, card })], turn: { id: 't1', state: 'awaiting_confirmation', status: null }, pending_action: card, last_seq: 1 }),
    );
    let declined: (v: unknown) => void = () => {};
    api.hikuDeclineAction.mockImplementationOnce(() => new Promise((resolve) => (declined = resolve)));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Not yet' }));
    expect(workingRow()).toHaveAttribute('data-mode', 'plain');
    expect(workingText()).toBe(HIKU_COPY.workingPlain);
    await act(async () =>
      declined({ data: { action_id: 'a2', status: 'declined', code: null, verification: null, new_action_id: null, confirmation_turn_id: 't-decline' } }),
    );
    expect(workingText()).toBe(HIKU_COPY.workingPlain);
    expect(screen.queryByText(HIKU_COPY.workingConfirm)).toBeNull();
  });

  it('a failed turn ends the row at once and shows the error reply', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ turn: { id: 't9', state: 'running', status: { kind: 'thinking' } } }));
    api.hikuEvents.mockResolvedValueOnce({
      events: [{ type: 'message', message: message(3, { kind: 'error', body: HIKU_COPY.wentWrong, turn_id: 't9' }) }, { type: 'turn_end', turn_id: 't9', state: 'failed' }],
    });
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText(HIKU_COPY.wentWrong)).toBeInTheDocument();
    expect(workingRow()).toBeNull();
    expect(workingStatus()).toHaveTextContent('');
  });

  it('a refused send ends the row at once ("Not sent.")', async () => {
    api.hikuSendMessage.mockRejectedValueOnce(new ApiError(HIKU_COPY.busyUser, 429, 'busy_user'));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
    await userEvent.type(screen.getByRole('textbox'), 'x{Enter}');
    expect(await screen.findByText(/Not sent\./)).toBeInTheDocument();
    expect(workingRow()).toBeNull();
  });

  it('Stop: the row goes still at once and says it is stopping', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ turn: { id: 't9', state: 'running', status: { kind: 'thinking' } } }));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    api.hikuCancelTurn.mockResolvedValue({ cancel_requested: true });
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    expect(api.hikuCancelTurn).toHaveBeenCalledWith('t9');
    expect(workingRow()).toHaveAttribute('data-mode', 'stopping');
    expect(workingText()).toBe(HIKU_COPY.workingStopping);
    expect(workingRow()!.querySelector('[data-hiku-mark]')).toHaveAttribute('data-animate', 'false');
  });

  it('a Stop the server did not take: the row works again, says so, and Stop can be pressed again', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ turn: { id: 't9', state: 'running', status: { kind: 'thinking' } } }));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    api.hikuCancelTurn
      .mockRejectedValueOnce(new ApiError('500 Internal Server Error', 500))
      .mockRejectedValueOnce(new ApiError('Could not reach the server.', 0))
      .mockResolvedValueOnce({ cancel_requested: true });
    renderPage(`/ask-hiku/${CID}`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_COPY.stopFailed);
      expect(workingRow()).toHaveAttribute('data-mode', 'words');
    }
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(workingRow()).toHaveAttribute('data-mode', 'stopping'));
    expect(screen.queryByText(HIKU_COPY.stopFailed)).toBeNull();
    expect(api.hikuCancelTurn).toHaveBeenCalledTimes(3);
  });

  it('a Stop that finds the turn already over (409) stays still until the chat says how it ended', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ turn: { id: 't9', state: 'running', status: { kind: 'thinking' } } }));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    api.hikuCancelTurn.mockRejectedValueOnce(new ApiError('turn_not_active', 409, 'turn_not_active'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(api.hikuCancelTurn).toHaveBeenCalled());
    expect(workingRow()).toHaveAttribute('data-mode', 'stopping');
    expect(screen.queryByText(HIKU_COPY.stopFailed)).toBeNull();
  });

  it('a Confirm on its way in one chat shows no wait in another chat; back in the first, it does', async () => {
    const OTHER = '99999999-2222-4333-8444-555555555555';
    const card = {
      id: 'a3', tool: 'ashby.enable_mapping', label: 'Go live', state: 'pending' as const,
      preview: { title: 'Ready to go live', facts: [{ label: 'Ashby job', value: 'Senior Backend Engineer' }] },
      preview_hash: 'ph-3', expires_at: new Date(Date.now() + 600_000).toISOString(),
    };
    api.hikuListConversations.mockResolvedValue({ conversations: [summary(), summary({ id: OTHER, title: 'Another chat', kind: 'other' })] });
    api.hikuGetConversation.mockImplementation(async (id: string) =>
      id === OTHER
        ? detail({ conversation: summary({ id: OTHER, title: 'Another chat', kind: 'other' }) })
        : detail({ messages: [message(1, { kind: 'card', body: null, card })], turn: { id: 't1', state: 'awaiting_confirmation', status: null }, pending_action: card, last_seq: 1 }),
    );
    api.hikuConfirmAction.mockImplementationOnce(() => new Promise(() => {}));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    expect(workingText()).toBe(HIKU_COPY.workingConfirm);
    await userEvent.click(screen.getByRole('link', { name: /Another chat/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Another chat' })).toBeInTheDocument();
    expect(workingRow()).toBeNull();
    expect(workingStatus()).toHaveTextContent('');
    await userEvent.click(screen.getByRole('link', { name: /Senior Backend Engineer screening/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeInTheDocument();
    expect(workingText()).toBe(HIKU_COPY.workingConfirm);
  });

  it('home: the first message and the row show while the chat is being made, then the chat carries on', async () => {
    let created: (v: unknown) => void = () => {};
    api.hikuCreateConversation.mockImplementationOnce(() => new Promise((resolve) => (created = resolve)));
    api.hikuSendMessage.mockResolvedValue({ status: 'queued', duplicate: false, turn_id: 't9', message: { id: 'm1', seq: 1 } });
    api.hikuGetConversation.mockImplementation(() => new Promise(() => {}));
    api.hikuEvents.mockImplementation(() => new Promise(() => {}));
    const { container } = renderPage('/ask-hiku');
    await userEvent.type(screen.getByRole('textbox'), 'How are my agents doing this week?{Enter}');
    expect(screen.getByRole('heading', { level: 1, name: HIKU_COPY.newChatTitle })).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'You said' })).toHaveTextContent('How are my agents doing this week?');
    expect(workingRow()).toHaveAttribute('data-mode', 'words');
    expect(workingStatus()).toHaveTextContent(HIKU_COPY.working);
    await expect(container).toHaveNoViolations();
    await act(async () => created({ conversation: summary({ id: CID, title: 'Agents this week' }) }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Agents this week' })).toBeInTheDocument();
    expect(workingRow()).not.toBeNull();
    expect(screen.getAllByText('How are my agents doing this week?')).toHaveLength(1);
  });
});

/* ── The right panel is for agent set-up only ───────────────────────────── */

/** A wide window (the progress panel sits beside the chat) or a phone, for `useMedia`. */
function mockScreen(kind: 'wide' | 'phone') {
  const matches = (query: string) => (kind === 'wide' ? query.includes('min-width: 1280px') : query.includes('max-width: 767px'));
  window.matchMedia = vi.fn((query: string) => ({
    matches: matches(query),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
const progressNav = () => screen.queryByRole('navigation', { name: 'Setup progress' });
const progressButton = () => screen.queryByRole('button', { name: 'Setup progress' });
const QUESTION = { kind: 'question' as const, title: 'Weekly numbers' };

describe('AskHikuPage: the progress panel only for agent set-up', () => {
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  it('a normal chat has no panel: no Setup progress column, no button, the log of lookups is not drawn', async () => {
    mockScreen('wide');
    api.hikuListConversations.mockResolvedValue({ conversations: [summary(QUESTION)] });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary(QUESTION) }));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Weekly numbers' })).toBeInTheDocument();
    await screen.findByRole('article', { name: 'Hiku said' });
    expect(progressNav()).toBeNull();
    expect(screen.queryByText(HIKU_COPY.actionLogHeading)).toBeNull();
    expect(progressButton()).toBeNull();
  });

  it('a normal chat on a narrower screen has no Setup progress button either', async () => {
    api.hikuListConversations.mockResolvedValue({ conversations: [summary(QUESTION)] });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary(QUESTION) }));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Weekly numbers' });
    expect(progressButton()).toBeNull();
    expect(screen.getByRole('button', { name: /^More actions for Weekly numbers/ })).toBeInTheDocument();
  });

  it('a set-up chat shows it: beside the chat on a wide screen, behind the button on a narrower one', async () => {
    mockScreen('wide');
    const wide = renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByRole('navigation', { name: 'Setup progress' })).toBeInTheDocument();
    expect(screen.getByText(HIKU_COPY.actionLogHeading)).toBeInTheDocument();
    expect(progressButton()).toBeNull();
    wide.unmount();
    delete (window as { matchMedia?: unknown }).matchMedia;
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Setup progress' }));
    expect(await screen.findByRole('navigation', { name: 'Setup progress' })).toBeInTheDocument();
  });

  it('a chat of another kind shows it once an agent is linked to it (the chat read says so)', async () => {
    mockScreen('wide');
    api.hikuListConversations.mockResolvedValue({ conversations: [summary({ ...QUESTION, role_id: 'role-1' })] });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ ...QUESTION, role_id: 'role-1' }) }));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByRole('navigation', { name: 'Setup progress' })).toBeInTheDocument();
  });

  it('does not flicker on while a normal chat loads, and stays off after it has loaded', async () => {
    mockScreen('wide');
    let release: (v: HikuConversationDetailResponse) => void = () => undefined;
    api.hikuListConversations.mockResolvedValue({ conversations: [summary(QUESTION)] });
    api.hikuGetConversation.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    api.hikuProgress.mockImplementation(() => new Promise(() => undefined));
    const seen: boolean[] = [];
    const watcher = new MutationObserver(() => seen.push(progressNav() !== null || document.body.textContent?.includes(HIKU_COPY.actionLogHeading) === true));
    renderPage(`/ask-hiku/${CID}`);
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
    await screen.findByRole('link', { name: /Weekly numbers/ });
    await act(async () => release(detail({ conversation: summary(QUESTION) })));
    await screen.findByRole('article', { name: 'Hiku said' });
    watcher.disconnect();
    expect(seen.some(Boolean)).toBe(false);
    expect(progressNav()).toBeNull();
  });

  it('appears without a reload when a normal chat turns into an agent set-up (the reply ends and an agent is linked)', async () => {
    mockScreen('wide');
    // The list read when the reply ends carries the agent the server linked meanwhile.
    api.hikuListConversations
      .mockResolvedValueOnce({ conversations: [summary(QUESTION)] })
      .mockResolvedValue({ conversations: [summary({ ...QUESTION, role_id: 'role-new' })] });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary(QUESTION), turn: { id: 't9', state: 'running', status: { kind: 'thinking' } } }));
    api.hikuProgress.mockResolvedValue({ ...progress, role_id: 'role-new' });
    let finish: (r: HikuEventsResponse) => void = () => undefined;
    api.hikuEvents
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      .mockResolvedValue({ events: [], idle: true });
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Weekly numbers' });
    expect(progressNav()).toBeNull();
    // A normal chat makes no progress read at all.
    expect(api.hikuProgress).not.toHaveBeenCalled();
    // The reply ends: the page reads the list again, sees the linked agent, and the panel comes up, with no reload.
    await act(async () => finish({ events: [{ type: 'message', message: message(3, { body: 'I saved a draft agent.', turn_id: 't9' }) }, { type: 'turn_end', turn_id: 't9', state: 'done' }] }));
    expect(await screen.findByText('I saved a draft agent.')).toBeInTheDocument();
    expect(await screen.findByRole('navigation', { name: 'Setup progress' }, { timeout: 4_000 })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open in Agents' })).toHaveLength(1);
  });

  it('the working row and the Stop button still work in a normal chat with no panel', async () => {
    mockScreen('wide');
    api.hikuListConversations.mockResolvedValue({ conversations: [summary(QUESTION)] });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary(QUESTION), turn: { id: 't9', state: 'running', status: { kind: 'tool', label: 'Reading the agents' } } }));
    api.hikuEvents.mockImplementation(() => new Promise(() => undefined));
    renderPage(`/ask-hiku/${CID}`);
    await waitFor(() => expect(workingText()).toBe('Reading the agents'));
    expect(workingStatus()).toHaveTextContent(/Reading the agents|working/i);
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(progressNav()).toBeNull();
  });
});

/* ── Names, rename and delete ───────────────────────────────────────────── */

const OTHER = '99999999-2222-4333-8444-555555555555';

describe('AskHikuPage: chat names, rename and delete', () => {
  it('the list and the title show the name the server made from the first message', async () => {
    api.hikuListConversations.mockResolvedValue({ conversations: [summary({ title: 'How many people applied this week?', kind: 'other' })] });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ title: 'How many people applied this week?', kind: 'other' }) }));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'How many people applied this week?' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /How many people applied this week\?/ })).toBeInTheDocument();
  });

  it('a first message started from home opens the chat and reads the list again, so the name shows at once', async () => {
    api.hikuListConversations
      .mockResolvedValueOnce({ conversations: [] })
      .mockResolvedValue({ conversations: [summary({ title: 'Backend role', kind: 'other' })] });
    api.hikuCreateConversation.mockResolvedValue({ conversation: summary({ title: 'New chat', kind: 'other' }) });
    api.hikuSendMessage.mockResolvedValue({ status: 'queued', duplicate: false, turn_id: 't9', message: { id: 'm1', seq: 1 } });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ title: 'Backend role', kind: 'other' }) }));
    renderPage('/ask-hiku');
    await userEvent.type(screen.getByRole('textbox'), 'Backend role{Enter}');
    expect(await screen.findByRole('heading', { level: 1, name: 'Backend role' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /Backend role/ })).toBeInTheDocument();
  });

  it('rename from the title: Enter saves, the name shows in the header and the list, focus goes back to the control', async () => {
    api.hikuRenameConversation.mockResolvedValue({ conversation: summary({ title: 'Q1 hiring plan' }) });
    renderPage(`/ask-hiku/${CID}`);
    const opener = await screen.findByRole('button', { name: 'Rename chat' });
    await userEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Rename this chat' });
    const box = within(dialog).getByRole('textbox', { name: 'Chat name' });
    expect(box).toHaveValue('Senior Backend Engineer screening');
    await waitFor(() => expect(box).toHaveFocus());
    await userEvent.clear(box);
    await userEvent.type(box, '  Q1 hiring plan {Enter}');
    expect(api.hikuRenameConversation).toHaveBeenCalledWith(CID, 'Q1 hiring plan');
    expect(await screen.findByRole('heading', { level: 1, name: 'Q1 hiring plan' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Q1 hiring plan/ })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('[data-hiku-action-status]')).toHaveTextContent(HIKU_COPY.chatRenamed);
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('rename from the header menu; Escape cancels without saving and returns focus to the menu button', async () => {
    renderPage(`/ask-hiku/${CID}`);
    const menu = await screen.findByRole('button', { name: /^More actions for Senior Backend Engineer screening/ });
    await userEvent.click(menu);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename chat' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename this chat' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Chat name' }), ' changed');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.hikuRenameConversation).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeInTheDocument();
    await waitFor(() => expect(menu).toHaveFocus());
  });

  it('rename from a row in the chat list, for a chat that is not open', async () => {
    api.hikuListConversations.mockResolvedValue({ conversations: [summary(), summary({ id: OTHER, title: 'Weekly numbers', kind: 'question' })] });
    api.hikuRenameConversation.mockResolvedValue({ conversation: summary({ id: OTHER, title: 'Monday numbers', kind: 'question' }) });
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Weekly numbers' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename chat' }));
    const box = within(await screen.findByRole('dialog', { name: 'Rename this chat' })).getByRole('textbox', { name: 'Chat name' });
    expect(box).toHaveValue('Weekly numbers');
    await userEvent.clear(box);
    await userEvent.type(box, 'Monday numbers{Enter}');
    expect(api.hikuRenameConversation).toHaveBeenCalledWith(OTHER, 'Monday numbers');
    expect(await screen.findByRole('link', { name: /Monday numbers/ })).toBeInTheDocument();
    // The open chat's title is untouched.
    expect(screen.getByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeInTheDocument();
  });

  it('an empty or over-long name is explained and not sent; a failed save says so and keeps the dialog', async () => {
    api.hikuRenameConversation.mockRejectedValue(new ApiError('500 Internal Server Error', 500));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Rename chat' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename this chat' });
    const box = within(dialog).getByRole('textbox', { name: 'Chat name' });
    await userEvent.clear(box);
    await userEvent.type(box, '   {Enter}');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(HIKU_COPY.renameEmpty);
    expect(api.hikuRenameConversation).not.toHaveBeenCalled();
    await userEvent.clear(box);
    await userEvent.click(box);
    await userEvent.paste('x'.repeat(81));
    await userEvent.keyboard('{Enter}');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(HIKU_COPY.renameTooLong);
    expect(api.hikuRenameConversation).not.toHaveBeenCalled();
    await userEvent.clear(box);
    await userEvent.type(box, 'Fine name{Enter}');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(HIKU_COPY.renameFailed);
    expect(screen.getByRole('dialog', { name: 'Rename this chat' })).toBeInTheDocument();
  });

  it('delete from a row in the list: confirm, the row goes, the open chat stays, focus lands in the list', async () => {
    api.hikuListConversations.mockResolvedValue({ conversations: [summary(), summary({ id: OTHER, title: 'Weekly numbers', kind: 'question' })] });
    api.hikuDeleteConversation.mockResolvedValue(undefined);
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Weekly numbers' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete chat' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this chat?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete chat' }));
    expect(api.hikuDeleteConversation).toHaveBeenCalledWith(OTHER);
    await waitFor(() => expect(screen.queryByRole('link', { name: /Weekly numbers/ })).toBeNull());
    expect(screen.getByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search chats' })).toHaveFocus());
  });

  it('delete is keyboard only: the menu, the dialog, Escape returns focus', async () => {
    renderPage(`/ask-hiku/${CID}`);
    const menu = await screen.findByRole('button', { name: /^More actions for Senior Backend Engineer screening/ });
    menu.focus();
    await userEvent.keyboard('{Enter}');
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(expect.arrayContaining(['Rename chat', 'Delete chat']));
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Delete this chat?' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.hikuDeleteConversation).not.toHaveBeenCalled();
    await waitFor(() => expect(menu).toHaveFocus());
  });

  it('a deleted chat opened by its address shows the not-found state with a way to a new chat, and no composer', async () => {
    api.hikuGetConversation.mockRejectedValue(new ApiError('Not found', 404, 'not_found'));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByRole('heading', { level: 1, name: HIKU_COPY.chatGoneTitle })).toBeInTheDocument();
    expect(screen.getByText(HIKU_COPY.chatGoneBody)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Reply to Hiku' })).toBeNull();
    expect(progressNav()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: HIKU_COPY.startNewChat }));
    expect(await screen.findByRole('heading', { level: 1, name: 'What do you need?' })).toBeInTheDocument();
  });

  it('delete or rename of a chat that is already gone (404) just leaves it out', async () => {
    api.hikuDeleteConversation.mockRejectedValue(new ApiError('Not found', 404, 'not_found'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: /^More actions for/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete chat' }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Delete this chat?' })).getByRole('button', { name: 'Delete chat' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'What do you need?' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Senior Backend Engineer screening/ })).toBeNull();
  });
});

describe('AskHikuPage: a chat deleted in another tab, long names', () => {
  it('S3: a send into a chat that is gone shows the not-available state, not a retry that can never work', async () => {
    api.hikuGetConversation.mockResolvedValueOnce(detail()).mockRejectedValue(new ApiError('Not found', 404, 'not_found'));
    api.hikuSendMessage.mockRejectedValue(new ApiError('Not found', 404, 'not_found'));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Senior Backend Engineer screening' });
    await userEvent.type(screen.getByRole('textbox'), 'Are you there?{Enter}');
    expect(await screen.findByRole('heading', { level: 1, name: HIKU_COPY.chatGoneTitle })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Reply to Hiku' })).toBeNull();
    // The list is read again too, so the chat leaves it.
    await waitFor(() => expect(api.hikuListConversations.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('N5: the progress panel is never drawn beside the not-available state', async () => {
    mockScreen('wide');
    api.hikuGetConversation.mockRejectedValue(new ApiError('Not found', 404, 'not_found'));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByRole('heading', { level: 1, name: HIKU_COPY.chatGoneTitle })).toBeInTheDocument();
    expect(progressNav()).toBeNull();
    expect(progressButton()).toBeNull();
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  it('N8: a 404 that does not say "not found" (Hiku switched off) is not taken for a chat already gone', async () => {
    api.hikuDeleteConversation.mockRejectedValue(new ApiError('404 Not Found', 404));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: /^More actions for/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete chat' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this chat?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete chat' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(HIKU_COPY.deleteFailed);
    expect(screen.getByRole('link', { name: /Senior Backend Engineer screening/ })).toBeInTheDocument();
  });

  it('N9: after a send into a chat that is still "New chat", the chat is read again so the name shows', async () => {
    const fresh = summary({ title: 'New chat', kind: 'other' });
    api.hikuListConversations.mockResolvedValue({ conversations: [fresh] });
    api.hikuGetConversation
      .mockResolvedValueOnce(detail({ conversation: fresh, messages: [], last_seq: 0, turn: null }))
      .mockResolvedValue(detail({ conversation: summary({ title: 'Are you there?', kind: 'other' }) }));
    api.hikuSendMessage.mockResolvedValue({ status: 'queued', duplicate: false, turn_id: 't7', message: { id: 'm9', seq: 1 } });
    api.hikuEvents.mockImplementation(() => new Promise(() => undefined));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'New chat' });
    await userEvent.type(screen.getByRole('textbox'), 'Are you there?{Enter}');
    expect(await screen.findByRole('heading', { level: 1, name: 'Are you there?' })).toBeInTheDocument();
  });

  it('N4: deleting the open chat from the phone\'s Chats slide-over closes the slide-over', async () => {
    mockScreen('phone');
    api.hikuDeleteConversation.mockResolvedValue(undefined);
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Chats' }));
    const sheet = await screen.findByRole('dialog', { name: 'Chats' });
    await userEvent.click(within(sheet).getByRole('button', { name: 'Actions for Senior Backend Engineer screening' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete chat' }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Delete this chat?' })).getByRole('button', { name: 'Delete chat' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'What do you need?' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Chats' })).toBeNull();
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  it('N3: titles are drawn with dir="auto", so a right-to-left name reads right', async () => {
    const name = '\u0645\u0631\u062D\u0628\u0627 \u0628\u0627\u0644\u0639\u0627\u0644\u0645';
    api.hikuListConversations.mockResolvedValue({ conversations: [summary({ title: name })] });
    api.hikuGetConversation.mockResolvedValue(detail({ conversation: summary({ title: name }) }));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByRole('heading', { level: 1, name })).toHaveAttribute('dir', 'auto');
    expect(screen.getByRole('link', { name: new RegExp(name) }).querySelector('span[dir="auto"]')).not.toBeNull();
  });
});

describe('AskHikuPage: thumbs under a Hiku reply (reply feedback)', () => {
  const helpfulButton = () => screen.getByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel });
  const notHelpfulButton = () => screen.getByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel });
  const stored = (value: 'up' | 'down', note: string | null = null) => ({ rating: { value, note, updated_at: T0 } });

  it('puts two real buttons under each Hiku text reply, and none under our message, a card or a notice', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({
      messages: [
        message(1, { author: 'user', body: 'Hello' }),
        message(2, { body: 'First answer.' }),
        message(3, { kind: 'notice', author: 'system', body: 'Job description uploaded.' }),
        message(4, { kind: 'error', body: 'Something went wrong on my side.' }),
        message(5, { body: 'Second answer.' }),
      ],
      last_seq: 5,
    }));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText('Second answer.')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel })).toHaveLength(2);
    for (const b of [...screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel }), ...screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel })]) {
      expect(b).toHaveAttribute('aria-pressed', 'false');
      expect(b.tagName).toBe('BUTTON');
    }
    // Our own message holds none.
    expect(within(screen.getByRole('article', { name: 'You said' })).queryByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel })).toBeNull();
  });

  it('says where a rating goes: in plain sight under the newest reply, and as the description of every group', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({ messages: [message(1, { body: 'Older answer.' }), message(2, { body: 'Newest answer.' })], last_seq: 2 }));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText('Newest answer.')).toBeInTheDocument();
    const visible = screen.getAllByText(HIKU_FEEDBACK_TEXT.disclosure).filter((el) => !el.classList.contains('sr-only'));
    expect(visible).toHaveLength(1);
    const groups = screen.getAllByRole('group', { name: HIKU_FEEDBACK_TEXT.groupLabel });
    expect(groups).toHaveLength(2);
    for (const g of groups) expect(g).toHaveAccessibleDescription(HIKU_FEEDBACK_TEXT.disclosure);
    // Each button is described by it too, so it is read before a press whichever control is reached first.
    for (const b of [...screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel }), ...screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel })]) {
      expect(b).toHaveAccessibleDescription(HIKU_FEEDBACK_TEXT.disclosure);
    }
    // Under the older reply the sentence is drawn as soon as the control is hovered or focused (and always where
    // there is no hover); under the newest it is always drawn.
    const marks = screen.getAllByText(HIKU_FEEDBACK_TEXT.disclosure).filter((el) => el.hasAttribute('data-hiku-disclosure'));
    expect(marks.map((m) => m.getAttribute('data-hiku-disclosure'))).toEqual(['on-hover-or-focus', 'always']);
    expect(marks[0].className).toMatch(/group-hover\/fb:not-sr-only/);
    expect(marks[0].className).toMatch(/group-focus-within\/fb:not-sr-only/);
    expect(marks[0].className).toMatch(/\[@media\(hover:none\)\]:not-sr-only/);
  });

  it('shows the rating the chat read carries, on a reload of an old chat', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({
      messages: [message(1, { body: 'Answer A.', rating: 'down', rating_note: 'Wrong week' }), message(2, { body: 'Answer B.', rating: 'up' })],
      last_seq: 2,
    }));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText('Answer B.')).toBeInTheDocument();
    const [firstNot, secondNot] = screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel });
    const [firstUp, secondUp] = screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel });
    expect([firstNot, firstUp, secondNot, secondUp].map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false', 'true']);
    // A stored rating does not reopen the note box.
    expect(screen.queryByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel })).toBeNull();
  });

  it('helpful: stored at once, pressed again it is taken back; the polite status says each', async () => {
    api.hikuRateReply.mockResolvedValue(stored('up'));
    api.hikuClearReplyRating.mockResolvedValue({ rating: null });
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel }));
    expect(api.hikuRateReply).toHaveBeenCalledWith(CID, 'm2', { rating: 'up' });
    await waitFor(() => expect(helpfulButton()).toHaveAttribute('aria-pressed', 'true'));
    expect(await screen.findByText(HIKU_FEEDBACK_TEXT.markedHelpful)).toBeInTheDocument();
    await userEvent.click(helpfulButton());
    expect(api.hikuClearReplyRating).toHaveBeenCalledWith(CID, 'm2');
    await waitFor(() => expect(helpfulButton()).toHaveAttribute('aria-pressed', 'false'));
    expect(await screen.findByText(HIKU_FEEDBACK_TEXT.cleared)).toBeInTheDocument();
    expect(api.hikuRateReply).toHaveBeenCalledTimes(1);
  });

  it('not helpful: stored, then the optional note; Save sends it, the rating stays either way', async () => {
    api.hikuRateReply.mockResolvedValueOnce(stored('down')).mockResolvedValueOnce(stored('down', 'It named the wrong week.'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel }));
    expect(api.hikuRateReply).toHaveBeenCalledWith(CID, 'm2', { rating: 'down' });
    const box = await screen.findByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel });
    await waitFor(() => expect(box).toHaveFocus());
    expect(box).toHaveAttribute('maxlength', '500');
    expect(screen.getByText(new RegExp(HIKU_FEEDBACK_TEXT.noteHint.replace('.', '\\.')))).toBeInTheDocument();
    await userEvent.type(box, '  It named   the wrong week. ');
    await userEvent.click(screen.getByRole('button', { name: HIKU_FEEDBACK_TEXT.noteSave }));
    expect(api.hikuRateReply).toHaveBeenLastCalledWith(CID, 'm2', { rating: 'down', note: 'It named the wrong week.' });
    await waitFor(() => expect(screen.queryByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel })).toBeNull());
    expect(notHelpfulButton()).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText(HIKU_FEEDBACK_TEXT.noteSaved)).toBeInTheDocument();
  });

  it('the note box does not take focus from where the person went while the save was on its way', async () => {
    let finish: (v: unknown) => void = () => undefined;
    api.hikuRateReply.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel }));
    // The composer is the page's only text box until the note box opens.
    const composer = screen.getByRole('textbox');
    await userEvent.click(composer);
    expect(composer).toHaveFocus();
    await act(async () => { finish(stored('down')); });
    const box = await screen.findByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel });
    expect(box).toBeInTheDocument();
    expect(composer).toHaveFocus();
    expect(box).not.toHaveFocus();
  });

  it('Skip and Escape close the note box without a second request; the rating stays and focus returns to the button', async () => {
    api.hikuRateReply.mockResolvedValue(stored('down'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel }));
    await screen.findByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel });
    await userEvent.click(screen.getByRole('button', { name: HIKU_FEEDBACK_TEXT.noteSkip }));
    expect(screen.queryByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel })).toBeNull();
    await waitFor(() => expect(notHelpfulButton()).toHaveFocus());
    expect(notHelpfulButton()).toHaveAttribute('aria-pressed', 'true');
    expect(api.hikuRateReply).toHaveBeenCalledTimes(1);

    // Switching to helpful and back to not helpful opens the box again; Escape skips.
    api.hikuRateReply.mockResolvedValue(stored('up'));
    await userEvent.click(helpfulButton());
    await waitFor(() => expect(helpfulButton()).toHaveAttribute('aria-pressed', 'true'));
    api.hikuRateReply.mockResolvedValue(stored('down'));
    await userEvent.click(notHelpfulButton());
    const box = await screen.findByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel });
    await userEvent.type(box, 'x{Escape}');
    expect(screen.queryByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel })).toBeNull();
    expect(notHelpfulButton()).toHaveAttribute('aria-pressed', 'true');
  });

  it('a note of only spaces is the same as Skip: nothing is sent', async () => {
    api.hikuRateReply.mockResolvedValue(stored('down'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: HIKU_FEEDBACK_TEXT.notHelpfulLabel }));
    const box = await screen.findByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel });
    await userEvent.type(box, '   ');
    await userEvent.click(screen.getByRole('button', { name: HIKU_FEEDBACK_TEXT.noteSave }));
    expect(screen.queryByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel })).toBeNull();
    expect(api.hikuRateReply).toHaveBeenCalledTimes(1);
  });

  it('a failed press goes back with a plain sentence; a failed note keeps the box open with what was typed', async () => {
    api.hikuRateReply.mockRejectedValueOnce(new ApiError('Server error', 500, 'hiku_error'));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel }));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_FEEDBACK_TEXT.failed);
    expect(helpfulButton()).toHaveAttribute('aria-pressed', 'false');

    api.hikuRateReply.mockResolvedValueOnce(stored('down')).mockRejectedValueOnce(new ApiError('Server error', 500, 'hiku_error'));
    await userEvent.click(notHelpfulButton());
    const box = await screen.findByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel });
    await userEvent.type(box, 'Wrong job');
    await userEvent.click(screen.getByRole('button', { name: HIKU_FEEDBACK_TEXT.noteSave }));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_FEEDBACK_TEXT.noteFailed);
    expect(screen.getByRole('textbox', { name: HIKU_FEEDBACK_TEXT.noteLabel })).toHaveValue('Wrong job');
    expect(notHelpfulButton()).toHaveAttribute('aria-pressed', 'true');
  });

  it('a second press while one is in flight waits: one request, and the button says it is busy', async () => {
    let finish: (v: unknown) => void = () => undefined;
    api.hikuRateReply.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel }));
    expect(helpfulButton()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(notHelpfulButton());
    await userEvent.click(helpfulButton());
    expect(api.hikuRateReply).toHaveBeenCalledTimes(1);
    expect(api.hikuClearReplyRating).not.toHaveBeenCalled();
    await act(async () => { finish(stored('up')); });
    await waitFor(() => expect(helpfulButton()).not.toHaveAttribute('aria-disabled'));
    expect(helpfulButton()).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows no thumbs while the reply is still being written, and shows them when the turn ends', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({
      messages: [message(1, { author: 'user', body: 'Go.' }), message(2, { body: 'Partway there.', turn_id: 't9' })],
      last_seq: 2,
      turn: { id: 't9', state: 'running', status: { kind: 'thinking' } },
    }));
    api.hikuEvents.mockImplementation(() => new Promise(() => undefined));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText('Partway there.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel })).toBeNull();
    expect(screen.queryByRole('group', { name: HIKU_FEEDBACK_TEXT.groupLabel })).toBeNull();
  });

  it('leaves older replies of a finished turn rateable while a later turn runs', async () => {
    api.hikuGetConversation.mockResolvedValue(detail({
      messages: [message(1, { body: 'Old answer.', turn_id: 't1' }), message(2, { author: 'user', body: 'More.' }), message(3, { body: 'Writing…', turn_id: 't9' })],
      last_seq: 3,
      turn: { id: 't9', state: 'running', status: { kind: 'thinking' } },
    }));
    api.hikuEvents.mockImplementation(() => new Promise(() => undefined));
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText('Writing…')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel })).toHaveLength(1);
  });

  it('writes the stored rating into the chat\'s cache, so another visit shows it before the next read', async () => {
    api.hikuRateReply.mockResolvedValue(stored('up'));
    const { client } = renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: HIKU_FEEDBACK_TEXT.helpfulLabel }));
    await waitFor(() => expect(helpfulButton()).toHaveAttribute('aria-pressed', 'true'));
    const held = client.getQueriesData<{ messages: HikuMessage[] }>({ queryKey: [] }).flatMap(([, data]) => data?.messages ?? []);
    expect(held.find((m) => m.id === 'm2')?.rating).toBe('up');
  });
});
