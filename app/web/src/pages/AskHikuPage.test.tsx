/**
 * The Ask Hiku page (design 8.3) against a mocked API: every state renders, an idle chat asks nothing
 * after its reads, a send shows at once and a failed one is retried under the SAME client id, the poll
 * runs only while a turn is active and stops on turn_end, and the limit, switched-off and sign-in states
 * disable the composer with the design's sentences.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AskHikuPage } from './AskHikuPage';
import { ApiError } from '../lib/api-client';
import { createAppQueryClient } from '../lib/query/client';
import { HIKU_COPY } from '../lib/hiku/copy';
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
  hikuDeclineAction: vi.fn(),
  hikuReportCsv: vi.fn(),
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

const summary = (over: Partial<HikuConversationSummary> = {}): HikuConversationSummary => ({
  id: CID, title: 'Senior Backend Engineer screening', kind: 'setup_christy', status: 'active',
  created_at: T0, last_message_at: T0, ...over,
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
    expect(screen.getByRole('heading', { level: 1, name: 'What do you want to set up?' })).toBeInTheDocument();
    expect(await screen.findByText('Senior Backend Engineer screening')).toBeInTheDocument();
    // The API sends no status line yet: the list says the chat's kind.
    expect(screen.getByText('Christy', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('Today')).toBeInTheDocument();
    expect(screen.getByText(HIKU_COPY.footer)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Add an AI screening round with Lexy/ }));
    expect(screen.getByRole('textbox', { name: 'Message to Hiku' })).toHaveValue('Add an AI screening round with Lexy for ');
    expect(screen.getByRole('button', { name: 'Lexy · AI screening' })).toHaveAttribute('aria-pressed', 'true');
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
    // Queued: the poll starts and the status line says Thinking.
    await waitFor(() => expect(api.hikuEvents).toHaveBeenCalledTimes(1));
    expect(api.hikuEvents.mock.calls[0][1]).toBe(3);
    expect(await screen.findByText(HIKU_COPY.thinking)).toBeInTheDocument();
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
    expect(screen.queryByText(HIKU_COPY.thinking)).toBeNull();
    await new Promise((r) => setTimeout(r, 2_100));
    expect(api.hikuEvents).toHaveBeenCalledTimes(2);
  }, 15_000);

  it('a pending card: the note under the composer; confirming sends the preview hash', async () => {
    api.hikuGetConversation.mockResolvedValue(
      detail({
        messages: [
          message(1, {
            kind: 'card',
            body: null,
            card: {
              type: 'confirm', pending_action_id: 'a1', tool_call_id: 'c1', tool: 'ashby.enable_mapping', label: 'Go live',
              preview: { kind: 'go_live', facts: [{ label: 'Ashby job', value: 'Senior Backend Engineer' }] },
              preview_hash: 'ph-1', expires_at: new Date(Date.now() + 600_000).toISOString(),
            },
          }),
        ],
        turn: { id: 't1', state: 'awaiting_confirmation', status: null },
        pending_action: { id: 'a1', tool: 'ashby.enable_mapping', expires_at: new Date(Date.now() + 600_000).toISOString() },
      }),
    );
    api.hikuConfirmAction.mockResolvedValue({ action: { id: 'a1', state: 'executed', expires_at: T0 }, turn: null });
    renderPage(`/ask-hiku/${CID}`);
    expect(await screen.findByText(HIKU_COPY.pendingCardNote)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(api.hikuConfirmAction).toHaveBeenCalledWith('a1', { preview_hash: 'ph-1', digest_opt_in: false });
    expect(await screen.findByText(HIKU_COPY.cardExecuted)).toBeInTheDocument();
    expect(screen.queryByText(HIKU_COPY.pendingCardNote)).toBeNull();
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
      expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    });
  }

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
