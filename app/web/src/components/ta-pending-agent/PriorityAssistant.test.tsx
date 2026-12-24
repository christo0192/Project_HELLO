/**
 * The Priority assistant (M059), web side: the launcher, the panel, a run from request to answer, every
 * failure in words, and polling that stops. Every person is invented; the API is a hand-held mock.
 */

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api-client';
import { resetBucketsForTests } from '../../lib/buckets';
import type { TaPendingAgentRun } from '../../lib/ta-pending-agent-types';
import { PriorityAssistant } from './PriorityAssistant';
import { ASSISTANT_ACCENT_EXAMPLE, ASSISTANT_EXAMPLES, POLL_MS, assistantExamples } from './priority-assistant-words';

const m = vi.hoisted(() => ({
  getTaPendingAgent: vi.fn(),
  startTaPendingAgentRun: vi.fn(),
  getTaPendingAgentRun: vi.fn(),
  cancelTaPendingAgentRun: vi.fn(),
  listBuckets: vi.fn(),
}));

vi.mock('../../api', () => ({ api: m }));
vi.mock('../../lib/auth', () => ({
  useAuthUserId: () => 'user-a',
  useAuthMe: () => null,
  useIsSharedViewer: () => false,
}));

const RUN = 'a0000000-0000-4000-8000-000000000001';
const OTHER_RUN = 'a0000000-0000-4000-8000-000000000002';
const HIGH = 'b0000000-0000-4000-8000-000000000001';
const LOW = 'b0000000-0000-4000-8000-000000000003';

const status = (over: Record<string, unknown> = {}) => ({ enabled: true, pending: 128, running_run_id: null, accent: 'off', ...over });

const run = (over: Partial<TaPendingAgentRun> = {}): TaPendingAgentRun => ({
  run_id: RUN,
  status: 'reading',
  request: 'Real B2C sales experience first',
  title: null,
  accent_lens: false,
  accent_note: null,
  total: 128,
  done: 57,
  result: null,
  ...over,
});

const doneRun = (over: Partial<TaPendingAgentRun> = {}): TaPendingAgentRun =>
  run({
    status: 'done',
    title: 'Real B2C sales',
    done: 128,
    filters_applied: [],
    result: {
      buckets: [
        { band: 'high', bucket_id: HIGH, name: 'High · Real B2C sales · 23 Dec 14:32', count: 21 },
        { band: 'medium', bucket_id: null, name: 'Medium · Real B2C sales · 23 Dec 14:32', count: 0 },
        { band: 'low', bucket_id: LOW, name: 'Low · Real B2C sales · 23 Dec 14:32', count: 19 },
      ],
      left_out: { no_transcript: 3, model_failed: 1, over_cap: 12 },
      overrode_ai: 9,
      rows: [
        {
          candidate_id: 'c1',
          name: 'Meera Iyer',
          band: 'high',
          reason: 'Sold insurance door to door for two years <img src=x onerror=alert(1)>',
          ai_recommendation: 'reject',
          overrode_ai: true,
        },
        {
          candidate_id: 'c2',
          name: 'Rahul Verma',
          band: 'low',
          reason: 'too little on the call to judge',
          ai_recommendation: 'borderline',
          overrode_ai: false,
        },
      ],
      note: null,
    },
    ...over,
  });

function apiError(status: number, code: string, body: unknown = { error: code }) {
  const error = new ApiError(code, status, code);
  error.body = body;
  return error;
}

async function openPanel(user = userEvent.setup()) {
  const launcher = await screen.findByRole('button', { name: 'Priority assistant: sort TA-pending candidates' });
  await user.click(launcher);
  const dialog = await screen.findByRole('dialog', { name: 'Priority assistant' });
  return { user, launcher, dialog, box: within(dialog).getByRole('textbox', { name: 'Your request' }) };
}

beforeEach(() => {
  resetBucketsForTests();
  for (const fn of Object.values(m)) fn.mockReset();
  m.getTaPendingAgent.mockResolvedValue(status());
  m.listBuckets.mockResolvedValue({ buckets: [] });
  m.cancelTaPendingAgentRun.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PriorityAssistant launcher', () => {
  it('draws nothing when the switch is off (404)', async () => {
    m.getTaPendingAgent.mockRejectedValue(apiError(404, 'not_found'));
    const { container } = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    await waitFor(() => expect(m.getTaPendingAgent).toHaveBeenCalled());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('leaves room under the page for the launcher only while it is drawn', async () => {
    m.getTaPendingAgent.mockResolvedValue({ enabled: false, pending: 0, running_run_id: null });
    const off = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    await waitFor(() => expect(m.getTaPendingAgent).toHaveBeenCalled());
    await act(async () => {});
    expect(off.container.querySelector('[data-assistant-room]')).toBeNull();
    off.unmount();
    m.getTaPendingAgent.mockResolvedValue(status());
    const on = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    await screen.findByRole('button', { name: 'Priority assistant: sort TA-pending candidates' });
    const room = on.container.querySelector('[data-assistant-room]');
    expect(room).not.toBeNull();
    expect(room).toHaveAttribute('aria-hidden', 'true');
    expect(room).toHaveClass('h-16');
  });

  it('draws nothing for a shared viewer (403) or an API without the call', async () => {
    m.getTaPendingAgent.mockRejectedValue(apiError(403, 'forbidden'));
    const first = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    await act(async () => {});
    expect(first.container).toBeEmptyDOMElement();
    first.unmount();
    m.getTaPendingAgent.mockImplementation(() => {
      throw new TypeError('not a function');
    });
    const second = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    await act(async () => {});
    expect(second.container).toBeEmptyDOMElement();
  });

  it('shows the pending count and opens with the text box focused', async () => {
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    expect(await screen.findByText('128 pending')).toBeInTheDocument();
    const { box, launcher } = await openPanel();
    expect(launcher).toHaveAccessibleDescription('128 pending');
    expect(box).toHaveFocus();
    expect(launcher).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/You can also name a job or dates\./)).toBeInTheDocument();
  });

  it('closes on Escape and gives focus back to the launcher', async () => {
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, launcher } = await openPanel();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(launcher).toHaveFocus();
    expect(launcher).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps its name, with a hidden spark and the count inside the pill', async () => {
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const launcher = await screen.findByRole('button', { name: 'Priority assistant: sort TA-pending candidates' });
    expect(launcher).toHaveAttribute('type', 'button');
    expect(launcher).toHaveAttribute('aria-expanded', 'false');
    expect(launcher).toHaveAccessibleDescription('128 pending');
    const spark = launcher.querySelector('svg');
    expect(spark).not.toBeNull();
    expect(spark).toHaveAttribute('aria-hidden', 'true');
    expect(spark).toHaveAttribute('focusable', 'false');
    expect(within(launcher).getByText('Priority assistant')).toBeInTheDocument();
    expect(within(launcher).getByText('128 pending')).toBeInTheDocument();
    // The glows and the fill are decoration only.
    for (const layer of launcher.querySelectorAll('.assistant-launcher__glow, .assistant-launcher__lift')) {
      expect(layer).toHaveAttribute('aria-hidden', 'true');
    }
  });

  it('pops the count only when the number changes, never on first paint or a re-read of the same number', async () => {
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const first = await screen.findByText('128 pending');
    expect(first).toHaveClass('assistant-launcher__count');
    expect(first).not.toHaveClass('assistant-launcher__count--pop');
    // Opening reads the status again: the same number, no pop.
    const { user, launcher } = await openPanel();
    await waitFor(() => expect(m.getTaPendingAgent).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.getByText('128 pending')).not.toHaveClass('assistant-launcher__count--pop');
    // A new number on the next read pops.
    m.getTaPendingAgent.mockResolvedValue(status({ pending: 120 }));
    await user.click(launcher);
    await user.click(launcher);
    const changed = await screen.findByText('120 pending');
    expect(changed).toHaveClass('assistant-launcher__count--pop');
    expect(launcher).toHaveAccessibleDescription('120 pending');
  });

  it('fills the text box from an example', async () => {
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box } = await openPanel();
    expect(ASSISTANT_EXAMPLES[0]).toBe('Sales Program Advisor US, added this week: real B2C sales first');
    await user.click(screen.getByRole('button', { name: ASSISTANT_EXAMPLES[1] }));
    expect(box).toHaveValue('Handled the price objection well');
    expect(box).toHaveFocus();
  });
});

describe('PriorityAssistant run', () => {
  it('posts the request on Enter and shows the progress with a Cancel', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(run());
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales experience first{Enter}');
    expect(m.startTaPendingAgentRun).toHaveBeenCalledWith('Real B2C sales experience first');
    expect(await within(dialog).findByText('Reading 57 of 128 candidates')).toHaveAttribute('aria-live', 'polite');
    expect(within(dialog).getByRole('progressbar', { name: 'Sort progress' })).toHaveAttribute('aria-valuenow', '45');
    expect(within(dialog).getByText('Real B2C sales experience first')).toBeInTheDocument();
    expect(box).toHaveValue('');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(m.cancelTaPendingAgentRun).toHaveBeenCalledWith(RUN);
  });

  it('shows the examples on the empty state only, so the conversation takes their room', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(doneRun());
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    const examples = within(dialog).getByRole('group', { name: 'Examples' });
    for (const example of ASSISTANT_EXAMPLES) expect(within(examples).getByRole('button', { name: example })).toBeInTheDocument();
    await user.type(box, 'Real B2C sales experience first{Enter}');
    await within(dialog).findByText('Medium 0');
    expect(within(dialog).queryByRole('group', { name: 'Examples' })).toBeNull();
    for (const example of ASSISTANT_EXAMPLES) expect(within(dialog).queryByRole('button', { name: example })).toBeNull();
    // The request box and Send stay.
    expect(within(dialog).getByRole('textbox', { name: 'Your request' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });

  it('hides the examples for a run picked up from elsewhere too', async () => {
    m.getTaPendingAgent.mockResolvedValue(status({ running_run_id: OTHER_RUN }));
    m.getTaPendingAgentRun.mockResolvedValue(run({ run_id: OTHER_RUN, request: 'Handled the price objection well' }));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { dialog } = await openPanel();
    await within(dialog).findByText('Reading 57 of 128 candidates');
    expect(within(dialog).queryByRole('group', { name: 'Examples' })).toBeNull();
  });

  it('Shift and Enter makes a new line instead of sending', async () => {
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box } = await openPanel();
    await user.type(box, 'First line{Shift>}{Enter}{/Shift}second');
    expect(box).toHaveValue('First line\nsecond');
    expect(m.startTaPendingAgentRun).not.toHaveBeenCalled();
  });

  it('sends nothing a second time while a run is going', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(run({ status: 'sorting' }));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales experience first{Enter}');
    await within(dialog).findByText('Sorting 57 of 128 candidates');
    await user.type(box, 'Another request{Enter}');
    const sendButton = within(dialog).getByRole('button', { name: 'Send' });
    expect(sendButton).toBeDisabled();
    await user.click(sendButton);
    expect(m.startTaPendingAgentRun).toHaveBeenCalledTimes(1);
  });

  it('shows the three counts with bucket links, the left-out counts and the Why list as plain text', async () => {
    const onOpenBucket = vi.fn();
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(doneRun());
    const { container } = render(<PriorityAssistant onOpenBucket={onOpenBucket} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales experience first{Enter}');
    const high = await within(dialog).findByRole('button', { name: 'High 21 candidates, open the bucket' });
    await user.click(high);
    expect(onOpenBucket).toHaveBeenCalledWith(HIGH);
    await user.click(within(dialog).getByRole('button', { name: 'Low 19 candidates, open the bucket' }));
    expect(onOpenBucket).toHaveBeenLastCalledWith(LOW);
    expect(within(dialog).queryByRole('button', { name: /^Medium/ })).toBeNull();
    expect(within(dialog).getByText('Medium 0')).toBeInTheDocument();
    expect(within(dialog).getByText('Real B2C sales')).toBeInTheDocument();
    expect(within(dialog).getByText('Disagreed with the AI recommendation on 9')).toBeInTheDocument();
    expect(within(dialog).getByText('3 had no transcript')).toBeInTheDocument();
    expect(within(dialog).getByText('1 could not be read')).toBeInTheDocument();
    expect(within(dialog).getByText('12 were over the 150 limit')).toBeInTheDocument();
    expect(within(dialog).getByText('Looked at: all TA pending')).toBeInTheDocument();
    // The Why list: the reason is characters, never markup.
    await user.click(within(dialog).getByText('Why'));
    expect(within(dialog).getByText(/<img src=x onerror=alert\(1\)>/)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    const highGroup = within(dialog).getByRole('region', { name: 'High' });
    expect(within(highGroup).getByText('Meera Iyer')).toBeInTheDocument();
    expect(within(highGroup).getByText('disagrees with AI')).toBeInTheDocument();
    const lowGroup = within(dialog).getByRole('region', { name: 'Low' });
    expect(within(lowGroup).queryByText('disagrees with AI')).toBeNull();
    // The page's bucket list is read again, and the text box is free for a new request.
    await waitFor(() => expect(m.listBuckets).toHaveBeenCalled());
    await user.type(box, 'Handled the price objection well');
    expect(within(dialog).getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('shows the filters the request named', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(
      run({
        filters_applied: [
          { label: 'Job', value: 'Sales Program Advisor US' },
          { label: 'Added', value: 'Last 7 days' },
        ],
      }),
    );
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, `${ASSISTANT_EXAMPLES[0]}{Enter}`);
    expect(
      await within(dialog).findByText('Looked at: TA pending · Job: Sales Program Advisor US · Added: Last 7 days'),
    ).toBeInTheDocument();
  });

  it('shows the accent note only when the accent lens ran', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(doneRun({ accent_lens: false, accent_note: 'Read from the transcript only.' }));
    const first = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    let opened = await openPanel();
    await opened.user.type(opened.box, 'Real B2C sales first{Enter}');
    await within(opened.dialog).findByText('Medium 0');
    expect(screen.queryByText('Read from the transcript only.')).toBeNull();
    first.unmount();

    m.getTaPendingAgentRun.mockResolvedValue(doneRun({ accent_lens: true, accent_note: 'Read from the transcript only.' }));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    opened = await openPanel();
    await opened.user.type(opened.box, 'Check English and MTI{Enter}');
    expect(await within(opened.dialog).findByText('Read from the transcript only.')).toBeInTheDocument();
  });

  it('says the note instead of the bands when nothing was bucketed', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    const answer = doneRun();
    answer.result = { ...answer.result!, buckets: [], rows: [], note: 'I can only sort TA-pending candidates.' };
    m.getTaPendingAgentRun.mockResolvedValue(answer);
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'What is the weather{Enter}');
    expect(await within(dialog).findByText('I can only sort TA-pending candidates.')).toBeInTheDocument();
    expect(within(dialog).queryByText(/^High/)).toBeNull();
  });

  it.each([
    ['interrupted', 'Stopped before finishing. Nothing was saved. Please ask again.'],
    ['model_unavailable', 'The assistant could not reach its model just now. Nothing was saved. Try again in a few minutes.'],
    ['bucket_limit', 'You have reached the bucket limit. Archive a bucket, then ask again.'],
    ['deadline', 'This took longer than 8 minutes, so it stopped. Nothing was saved. Try a narrower request.'],
    ['internal', 'Something went wrong on our side. Nothing was saved. Please ask again.'],
  ] as const)('says a failed run (%s) in words', async (code, words) => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(run({ status: 'failed', error: code }));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales first{Enter}');
    expect(await within(dialog).findByText(words)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('says a run the server no longer has (404) may have saved its buckets', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockRejectedValue(apiError(404, 'not_found'));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales first{Enter}');
    expect(await within(dialog).findByText(/This sort is no longer shown here\. If it had finished, its buckets are saved/)).toBeInTheDocument();
  });

  it.each([
    [422, 'nothing_pending', 'No candidates are waiting for a TA decision right now.'],
    [503, 'busy', 'Two sorts are already running. Try again in a minute.'],
    [503, 'service_unavailable', 'The assistant is not available just now. Try again in a few minutes.'],
    [400, 'invalid_request', 'Write a request of 3 to 1,000 characters.'],
  ] as const)('says a refused request (%s %s) in words and keeps the text', async (code, error, words) => {
    m.startTaPendingAgentRun.mockRejectedValue(apiError(code, error));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales first{Enter}');
    expect(await within(dialog).findByText(words)).toBeInTheDocument();
    expect(box).toHaveValue('Real B2C sales first');
    expect(m.getTaPendingAgentRun).not.toHaveBeenCalled();
  });

  it('attaches to the run already going (run_in_progress)', async () => {
    m.startTaPendingAgentRun.mockRejectedValue(apiError(409, 'run_in_progress', { error: 'run_in_progress', run_id: OTHER_RUN }));
    m.getTaPendingAgentRun.mockResolvedValue(run({ run_id: OTHER_RUN, request: 'Strong closers first', done: 10 }));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales first{Enter}');
    expect(await within(dialog).findByText('Reading 10 of 128 candidates')).toBeInTheDocument();
    expect(m.getTaPendingAgentRun).toHaveBeenCalledWith(OTHER_RUN);
    expect(within(dialog).getByText('Strong closers first')).toBeInTheDocument();
    expect(within(dialog).getByText('You already have a sort running. It is shown above.')).toBeInTheDocument();
  });

  it('picks up a run already going from the status call when the panel opens', async () => {
    m.getTaPendingAgent.mockResolvedValue(status({ running_run_id: OTHER_RUN }));
    m.getTaPendingAgentRun.mockResolvedValue(run({ run_id: OTHER_RUN, request: 'Handled the price objection well' }));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { dialog } = await openPanel();
    expect(await within(dialog).findByText('Reading 57 of 128 candidates')).toBeInTheDocument();
    expect(m.getTaPendingAgentRun).toHaveBeenCalledWith(OTHER_RUN);
    expect(within(dialog).getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('reads the run every 2 seconds and stops once it is done', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValueOnce(run()).mockResolvedValue(doneRun());
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales first{Enter}');
    await within(dialog).findByText('Reading 57 of 128 candidates');
    expect(await within(dialog).findByText('Medium 0', {}, { timeout: POLL_MS + 2_000 })).toBeInTheDocument();
    expect(m.getTaPendingAgentRun).toHaveBeenCalledTimes(2);
    await act(() => new Promise((r) => setTimeout(r, POLL_MS + 500)));
    expect(m.getTaPendingAgentRun).toHaveBeenCalledTimes(2);
  });

  it('stops reading when it is unmounted', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(run());
    const view = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales first{Enter}');
    await within(dialog).findByText('Reading 57 of 128 candidates');
    const calls = m.getTaPendingAgentRun.mock.calls.length;
    view.unmount();
    await act(() => new Promise((r) => setTimeout(r, POLL_MS + 500)));
    expect(m.getTaPendingAgentRun).toHaveBeenCalledTimes(calls);
  });

  it('has no axe violations, open with an answer', async () => {
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    m.getTaPendingAgentRun.mockResolvedValue(doneRun({ accent_lens: true, accent_note: 'Read from the transcript only.' }));
    const { container } = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Real B2C sales first{Enter}');
    await within(dialog).findByText('Medium 0');
    await user.click(within(dialog).getByText('Why'));
    await expect(container).toHaveNoViolations();
  });
});

describe('PriorityAssistant accent by audio (M060)', () => {
  it('offers the accent example only when the server listens to the call', async () => {
    expect(ASSISTANT_ACCENT_EXAMPLE).toBe('Clear, neutral accent first (listens to the call)');
    expect(ASSISTANT_ACCENT_EXAMPLE).toContain('accent');
    expect(assistantExamples('audio')).toEqual([...ASSISTANT_EXAMPLES, ASSISTANT_ACCENT_EXAMPLE]);
    for (const accent of ['transcript', 'off', undefined, null] as const) expect(assistantExamples(accent)).toEqual(ASSISTANT_EXAMPLES);

    for (const accent of ['off', 'transcript', 'percent', undefined]) {
      m.getTaPendingAgent.mockResolvedValue(status({ accent }));
      const view = render(<PriorityAssistant onOpenBucket={vi.fn()} />);
      const { dialog } = await openPanel();
      expect(within(dialog).getByRole('button', { name: ASSISTANT_EXAMPLES[0] })).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: ASSISTANT_ACCENT_EXAMPLE })).toBeNull();
      view.unmount();
    }

    m.getTaPendingAgent.mockResolvedValue(status({ accent: 'audio' }));
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.click(within(dialog).getByRole('button', { name: ASSISTANT_ACCENT_EXAMPLE }));
    expect(box).toHaveValue(ASSISTANT_ACCENT_EXAMPLE);
  });

  it('shows the listening note where notes are shown, and counts the candidates left out with no accent result', async () => {
    const note = 'Accent was sorted by listening to the call recording with a voice model, not from the text.';
    m.getTaPendingAgent.mockResolvedValue(status({ accent: 'audio' }));
    m.startTaPendingAgentRun.mockResolvedValue({ run_id: RUN });
    const answer = doneRun({ accent_lens: true, accent_note: note });
    answer.result = { ...answer.result!, left_out: { no_transcript: 0, model_failed: 0, over_cap: 0, no_accent_result: 7 } };
    m.getTaPendingAgentRun.mockResolvedValue(answer);
    render(<PriorityAssistant onOpenBucket={vi.fn()} />);
    const { user, box, dialog } = await openPanel();
    await user.type(box, 'Non MTI first{Enter}');
    expect(await within(dialog).findByText(note)).toBeInTheDocument();
    expect(within(within(dialog).getByRole('list', { name: 'Left out' })).getByText('7 had no accent result yet')).toBeInTheDocument();
  });
});
