import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_A, apiError, makeOverview } from '../../test/botKnowledgeFixtures';

const api = vi.hoisted(() => ({ tryBotKnowledge: vi.fn() }));
vi.mock('../../api', () => ({ api }));

import { TryItPanel } from './TryItPanel';
import { COPY } from './botKnowledgeCopy';

const jobs = makeOverview().jobs;
const reply = {
  outcome: 'reply',
  messages: [
    { by: 'bot', text: 'Happy to share what I know about pay.' },
    { by: 'code', text: 'Fixed pay is 3.5 to 5 LPA plus monthly incentives.' },
  ],
  items_given: [{ id: 'i1', heading: 'timings', label: 'Working hours' }],
  pay_item_id: 'p1',
  website_sent: false,
  dropped: [{ text: 'You will surely be selected.', reason: 'filter_promise', message: 'A promise' }],
  would_list_question: true,
  ms: 2340,
  prompt_version: 'v-k1',
  enabled: true,
};

beforeEach(() => {
  api.tryBotKnowledge.mockReset();
});

const box = () => screen.getByLabelText(COPY.tryPlaceholder) as HTMLTextAreaElement;

describe('TryItPanel', () => {
  it('sends the scenario and chat and shows the reply with items, removed sentences and time', async () => {
    api.tryBotKnowledge.mockResolvedValue(reply);
    render(<TryItPanel jobs={jobs} />);
    expect(screen.getByText(COPY.tryBanner)).toBeInTheDocument();
    expect(screen.getByText(COPY.tryEmpty)).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: 'What is the salary?' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await screen.findByText('Happy to share what I know about pay.')).toBeInTheDocument();
    expect(api.tryBotKnowledge).toHaveBeenCalledWith(
      {
        bot: 'christy',
        job_mapping_id: JOB_A,
        use: 'draft',
        christy_situation: 'warm_before_call',
        tap: false,
        chat: [{ from: 'candidate', text: 'What is the salary?' }],
      },
      expect.anything(),
    );
    expect(screen.getByText('Working hours')).toBeInTheDocument();
    expect(screen.getByText(COPY.tryPayLine)).toBeInTheDocument();
    expect(screen.getByText(COPY.tryWouldList)).toBeInTheDocument();
    expect(screen.getByText('2.3 s')).toBeInTheDocument();
    fireEvent.click(screen.getByText('1 sentence removed'));
    expect(screen.getByText('You will surely be selected.')).toBeInTheDocument();
    expect(screen.getByText('Why: A promise')).toBeInTheDocument();
    expect(box().value).toBe('');

    // The next turn carries the whole chat, the bot's lines included.
    api.tryBotKnowledge.mockResolvedValue({ ...reply, messages: [{ by: 'bot', text: 'It is in English.' }], dropped: [], pay_item_id: null });
    fireEvent.click(screen.getByRole('button', { name: 'Can I do it in Hindi?' }));
    expect(await screen.findByText('It is in English.')).toBeInTheDocument();
    expect(api.tryBotKnowledge.mock.calls[1][0].chat).toEqual([
      { from: 'candidate', text: 'What is the salary?' },
      { from: 'bot', text: 'Happy to share what I know about pay.' },
      { from: 'bot', text: 'Fixed pay is 3.5 to 5 LPA plus monthly incentives.' },
      { from: 'candidate', text: 'Can I do it in Hindi?' },
    ]);
  });

  it('code lines are marked as added by the system', async () => {
    api.tryBotKnowledge.mockResolvedValue(reply);
    render(<TryItPanel jobs={jobs} />);
    fireEvent.change(box(), { target: { value: 'Pay?' } });
    fireEvent.click(screen.getByRole('button', { name: COPY.trySend }));
    const line = await screen.findByText(/Fixed pay is 3.5 to 5 LPA/);
    expect(line).toHaveTextContent(`${COPY.tryAddedBySystem} Fixed pay is 3.5 to 5 LPA plus monthly incentives.`);
    expect(line.className).toMatch(/italic/);
  });

  it('Start again clears without any request', async () => {
    api.tryBotKnowledge.mockResolvedValue(reply);
    render(<TryItPanel jobs={jobs} />);
    fireEvent.change(box(), { target: { value: 'Hello' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await screen.findByText('Happy to share what I know about pay.');
    expect(api.tryBotKnowledge).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: COPY.tryStartAgain }));
    expect(screen.queryByText('Happy to share what I know about pay.')).toBeNull();
    expect(screen.getByText(COPY.tryEmpty)).toBeInTheDocument();
    expect(api.tryBotKnowledge).toHaveBeenCalledTimes(1);
  });

  it('Shift and Enter make a new line instead of sending', () => {
    render(<TryItPanel jobs={jobs} />);
    fireEvent.change(box(), { target: { value: 'Line one' } });
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    expect(api.tryBotKnowledge).not.toHaveBeenCalled();
  });

  it('429 shows the wait message', async () => {
    api.tryBotKnowledge.mockRejectedValue(apiError(429, { error: 'rate_limited' }));
    render(<TryItPanel jobs={jobs} />);
    fireEvent.change(box(), { target: { value: 'Is this real?' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.tryTooMany);
    // The words go back into the box for another try.
    await waitFor(() => expect(box().value).toBe('Is this real?'));
    const chat = screen.getByRole('region', { name: 'Test chat' });
    expect(within(chat).queryByText('Is this real?')).toBeNull();
  });

  it('sends Lexy with her situation', async () => {
    api.tryBotKnowledge.mockResolvedValue({ ...reply, dropped: [] });
    render(<TryItPanel jobs={jobs} />);
    fireEvent.click(within(screen.getByRole('group', { name: 'Bot' })).getByRole('button', { name: 'Lexy' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Use' })).getByRole('button', { name: 'Live only' }));
    fireEvent.change(box(), { target: { value: 'Hi' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(api.tryBotKnowledge).toHaveBeenCalled());
    expect(api.tryBotKnowledge.mock.calls[0][0]).toEqual({
      bot: 'lexy',
      job_mapping_id: JOB_A,
      use: 'live',
      lexy_status: 'not_booked',
      chat: [{ from: 'candidate', text: 'Hi' }],
    });
  });
});
