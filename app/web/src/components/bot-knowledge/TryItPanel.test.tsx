import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_A, apiError, makeOverview } from '../../test/botKnowledgeFixtures';

const api = vi.hoisted(() => ({ tryBotKnowledge: vi.fn() }));
vi.mock('../../api', () => ({ api }));

import { TryItPanel, chatForRequest, isPlaceholder } from './TryItPanel';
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
    const line = await within(screen.getByRole('region', { name: 'Test chat' })).findByText(/Fixed pay is 3.5 to 5 LPA/);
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

  it.each([
    ['fallback', [{ by: 'code', text: '(the fallback line: model_bad_json)' }], COPY.tryOutcome.fallback],
    ['buttons', [{ by: 'code', text: '(buttons to confirm: yes)' }], COPY.tryOutcome.buttons],
    ['booking_link', [{ by: 'bot', text: 'Here is the page to book your interview.' }, { by: 'code', text: '(the booking link goes here)' }], COPY.tryOutcome.booking_link],
    ['call_now_offer', [{ by: 'code', text: 'Tap Call me now and we will ring you.' }], COPY.tryOutcome.call_now_offer],
    ['no_detail', [{ by: 'code', text: 'Sorry, I do not have that detail right now.' }], COPY.tryOutcome.no_detail],
  ] as const)('the %s outcome reads as one plain line, never an internal code', async (outcome, messages, line) => {
    api.tryBotKnowledge.mockResolvedValue({ ...reply, outcome, messages, dropped: [], pay_item_id: null, would_list_question: outcome === 'no_detail' });
    render(<TryItPanel jobs={jobs} />);
    fireEvent.change(box(), { target: { value: 'yes ok' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    const chat = screen.getByRole('region', { name: 'Test chat' });
    expect(await within(chat).findByText(line)).toBeInTheDocument();
    expect(chat).not.toHaveTextContent(/\(the fallback line|\(buttons to confirm|\(the booking link goes here\)|model_bad_json/);
    // Real text the system adds is still shown (the candidate would read it).
    for (const m of messages) if (!m.text.startsWith('(')) expect(chat).toHaveTextContent(m.text);
    // The screen reader hears the note, not the candidate's own words again.
    expect(screen.getByText(new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), { selector: 'p[aria-live]' })).toBeInTheDocument();
  });

  it('the API messages as WhatsApp shows them: buttons, a sample note, added lines, and why a fallback came', async () => {
    api.tryBotKnowledge.mockResolvedValueOnce({
      ...reply,
      outcome: 'buttons',
      messages: [{ by: 'code', kind: 'confirm', text: 'Shall we go ahead with the call?', buttons: ['Yes', 'No'] }],
      dropped: [],
      pay_item_id: null,
      would_list_question: false,
      pay_reason: "Not sent: the candidate's message is not a question about pay.",
      website_reason: 'Not asked.',
      fallback_reason: null,
    });
    render(<TryItPanel jobs={jobs} />);
    fireEvent.change(box(), { target: { value: 'yes ok' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    const chat = screen.getByRole('region', { name: 'Test chat' });
    expect(await within(chat).findByText('Shall we go ahead with the call?')).toBeInTheDocument();
    const buttons = within(chat).getByRole('list', { name: COPY.tryButtons });
    expect(within(buttons).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Yes', 'No']);
    expect(within(chat).getByText(COPY.tryFixedText)).toBeInTheDocument();
    expect(within(chat).getByText(COPY.tryOutcome.buttons)).toBeInTheDocument();
    // "Pay: Not a pay question." is not shown for a question that is not about pay.
    expect(within(chat).queryByText(/^Pay:/)).toBeNull();

    api.tryBotKnowledge.mockResolvedValueOnce({
      ...reply,
      outcome: 'reply',
      messages: [
        {
          by: 'bot',
          kind: 'chat',
          text: 'Happy to share.\nFixed pay is 3.5 to 5 LPA.\nOur official website is https://www.example-hiring.test',
          added: ['pay', 'website'],
        },
      ],
      dropped: [],
      pay_item_id: 'p1',
      website_sent: true,
      pay_reason: 'Sent.',
      website_reason: 'Sent.',
      fallback_reason: null,
    });
    fireEvent.change(box(), { target: { value: 'What is the salary?' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await within(chat).findByText(COPY.tryAddedPay)).toBeInTheDocument();
    expect(within(chat).getByText(COPY.tryAddedWebsite)).toBeInTheDocument();

    api.tryBotKnowledge.mockResolvedValueOnce({
      ...reply,
      outcome: 'booking_link',
      messages: [{ by: 'code', kind: 'booking_link', text: 'Book your interview here: https://booking-link.example/book', sample: true, note: 'The address is a sample.' }],
      dropped: [],
      pay_item_id: null,
      pay_reason: "Not sent: the candidate's message is not a question about pay.",
      website_reason: 'Not asked.',
      fallback_reason: null,
    });
    fireEvent.change(box(), { target: { value: 'Can I book?' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await within(chat).findByText('The address is a sample.')).toBeInTheDocument();
    expect(within(chat).getByText(COPY.tryOutcome.booking_link)).toBeInTheDocument();

    api.tryBotKnowledge.mockResolvedValueOnce({
      ...reply,
      outcome: 'fallback',
      messages: [{ by: 'code', kind: 'fallback', text: 'Sorry, I cannot answer that just now.' }],
      dropped: [],
      pay_item_id: null,
      pay_reason: 'Pay is switched off in Settings.',
      website_reason: 'Not asked.',
      fallback_reason: 'The reply took too long.',
    });
    fireEvent.change(box(), { target: { value: 'Is the package good?' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await within(chat).findByText(`${COPY.tryOutcome.fallback} ${COPY.tryWhy} The reply took too long.`)).toBeInTheDocument();
    // Every real message went back to the bot as its own words, in order.
    const sent = api.tryBotKnowledge.mock.calls[3][0].chat;
    expect(sent.filter((l: { from: string }) => l.from === 'bot').map((l: { text: string }) => l.text)).toEqual([
      'Shall we go ahead with the call?',
      'Happy to share.\nFixed pay is 3.5 to 5 LPA.\nOur official website is https://www.example-hiring.test',
      'Book your interview here: https://booking-link.example/book',
    ]);
  });

  it("with pay off, the API's own reason is the line under a pay question, and a sample link is marked", async () => {
    api.tryBotKnowledge.mockResolvedValueOnce({
      ...reply,
      messages: [{ by: 'bot', kind: 'chat', text: 'I do not have the pay details.' }],
      dropped: [],
      pay_item_id: null,
      pay_reason: 'Pay is switched off in Settings, so the bots never send Pay text.',
      website_reason: 'No official website is set in Settings.',
      fallback_reason: null,
    });
    render(<TryItPanel jobs={jobs} payAllowed={false} isAdmin onOpenSettings={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'What is the salary?' }));
    expect(await screen.findByText('Pay is switched off in Settings, so the bots never send Pay text.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: COPY.changeInSettings })).toBeInTheDocument();
    // Under a question that is not about pay, nothing is said about pay.
    api.tryBotKnowledge.mockResolvedValueOnce({
      ...reply,
      outcome: 'booking_link',
      messages: [{ by: 'code', kind: 'booking_link', text: 'Book here: https://booking-link.example/book', sample: true }],
      dropped: [],
      pay_item_id: null,
      pay_reason: 'Pay is switched off in Settings, so the bots never send Pay text.',
      website_reason: 'No official website is set in Settings.',
      fallback_reason: null,
    });
    fireEvent.change(box(), { target: { value: 'Can I book?' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await screen.findByText(COPY.trySample)).toBeInTheDocument();
    expect(screen.getAllByText('Pay is switched off in Settings, so the bots never send Pay text.')).toHaveLength(1);
  });

  it('a pay question that got no pay text shows the reason when pay is on', async () => {
    api.tryBotKnowledge.mockResolvedValue({
      ...reply,
      messages: [{ by: 'bot', kind: 'chat', text: 'I do not have the pay details.' }],
      dropped: [],
      pay_item_id: null,
      pay_reason: 'There is no live Pay text for this bot and job.',
      website_reason: 'Not asked.',
      fallback_reason: null,
    });
    render(<TryItPanel jobs={jobs} payAllowed />);
    fireEvent.click(screen.getByRole('button', { name: 'What is the salary?' }));
    expect(await screen.findByText('Pay: There is no live Pay text for this bot and job.')).toBeInTheDocument();
  });

  it('bracketed stand-ins are never sent back to the bot as its own words; real system text is', async () => {
    api.tryBotKnowledge.mockResolvedValue({
      ...reply,
      outcome: 'booking_link',
      messages: [
        { by: 'bot', text: 'Here is the page to book.' },
        { by: 'code', text: 'Our official website is https://www.example-hiring.test' },
        { by: 'code', text: '(the booking link goes here)' },
      ],
      dropped: [],
      pay_item_id: null,
    });
    render(<TryItPanel jobs={jobs} />);
    fireEvent.change(box(), { target: { value: 'Can I book?' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await screen.findByText('Here is the page to book.');
    api.tryBotKnowledge.mockResolvedValue({ ...reply, messages: [{ by: 'bot', text: 'Sure.' }], dropped: [] });
    fireEvent.change(box(), { target: { value: 'Thanks' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await screen.findByText('Sure.');
    expect(api.tryBotKnowledge.mock.calls[1][0].chat).toEqual([
      { from: 'candidate', text: 'Can I book?' },
      { from: 'bot', text: 'Here is the page to book.' },
      { from: 'bot', text: 'Our official website is https://www.example-hiring.test' },
      { from: 'candidate', text: 'Thanks' },
    ]);
    expect(isPlaceholder({ by: 'code', text: '(buttons to confirm: stop)' })).toBe(true);
    expect(isPlaceholder({ by: 'bot', text: '(smiles)' })).toBe(false);
  });

  it('sends the last 10 lines only', () => {
    const lines = Array.from({ length: 12 }, (_, i) => ({ kind: 'candidate' as const, text: `Line ${i + 1}` }));
    const chat = chatForRequest(lines);
    expect(chat).toHaveLength(10);
    expect(chat[0].text).toBe('Line 3');
    expect(chat[9].text).toBe('Line 12');
  });

  it('a pay question with pay switched off says why no pay text came, with Settings for an admin', async () => {
    api.tryBotKnowledge.mockResolvedValue({ ...reply, messages: [{ by: 'bot', text: 'I do not have the pay details.' }], pay_item_id: null, dropped: [] });
    const onOpenSettings = vi.fn();
    const first = render(<TryItPanel jobs={jobs} payAllowed={false} isAdmin onOpenSettings={onOpenSettings} />);
    fireEvent.click(screen.getByRole('button', { name: 'What is the salary?' }));
    expect(await screen.findByText(COPY.payOff)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: COPY.changeInSettings }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    // Not for a question about something else.
    api.tryBotKnowledge.mockResolvedValue({ ...reply, messages: [{ by: 'bot', text: 'About 10 minutes.' }], pay_item_id: null, dropped: [] });
    fireEvent.click(screen.getByRole('button', { name: 'How long is the call?' }));
    await screen.findByText('About 10 minutes.');
    expect(screen.getAllByText(COPY.payOff)).toHaveLength(1);
    first.unmount();

    // An interviewer gets the line without the button; with pay on there is no line.
    const second = render(<TryItPanel jobs={jobs} payAllowed={false} />);
    api.tryBotKnowledge.mockResolvedValue({ ...reply, messages: [{ by: 'bot', text: 'I do not have the pay details.' }], pay_item_id: null, dropped: [] });
    fireEvent.click(screen.getByRole('button', { name: 'What is the salary?' }));
    expect(await screen.findByText(new RegExp(COPY.payOffTeamHint))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: COPY.changeInSettings })).toBeNull();
    second.unmount();
    render(<TryItPanel jobs={jobs} payAllowed />);
    fireEvent.click(screen.getByRole('button', { name: 'What is the salary?' }));
    await screen.findByText('I do not have the pay details.');
    expect(screen.queryByText(COPY.payOff)).toBeNull();
  });

  it('M067: an admin sees which source and section an answer came from; an answer without one shows no such line', async () => {
    api.tryBotKnowledge.mockResolvedValue({
      ...reply, messages: [{ by: 'bot', text: 'We started in 2014.' }], items_given: [], pay_item_id: null, dropped: [{ text: 'It is a remote role.', reason: 'filter_all_jobs' }],
      answer_from: [{ source: 'About us page', section: 'Who we are' }, { source: '', section: 'What we do' }],
    });
    render(<TryItPanel jobs={jobs} isAdmin />);
    fireEvent.change(box(), { target: { value: 'Since when are you there?' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(await screen.findByText('Answer from: About us page, Who we are')).toBeInTheDocument();
    expect(screen.getByText('Answer from: What we do')).toBeInTheDocument();
    expect(screen.queryByText(COPY.tryNoKnowledge)).toBeNull();
    fireEvent.click(screen.getByText('1 sentence removed'));
    expect(screen.getByText('Why: Jobs differ, and only a page for all jobs says it')).toBeInTheDocument();
    // No source used, then sources that could not be read.
    for (const more of [{ answer_from: [] }, { sources_unread: true as const }]) {
      api.tryBotKnowledge.mockResolvedValue({ ...reply, messages: [{ by: 'bot', text: `Hello ${Object.keys(more)[0]}` }], items_given: [], dropped: [], ...more });
      fireEvent.change(box(), { target: { value: 'Hello?' } });
      fireEvent.keyDown(box(), { key: 'Enter' });
      expect(await screen.findByText(`Hello ${Object.keys(more)[0]}`)).toBeInTheDocument();
    }
    expect(screen.getAllByText(/^Answer from:/)).toHaveLength(2);
    expect(screen.getAllByText(COPY.tryNoKnowledge)).toHaveLength(2);
    expect(screen.getByText(COPY.trySourcesUnread)).toBeInTheDocument();
  });

  it('changing the bot, job or situation clears the chat with a note; Use does not', async () => {
    api.tryBotKnowledge.mockResolvedValue({ ...reply, dropped: [] });
    render(<TryItPanel jobs={jobs} />);
    const chat = screen.getByRole('region', { name: 'Test chat' });
    fireEvent.change(box(), { target: { value: 'Hello' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await screen.findByText('Happy to share what I know about pay.');
    fireEvent.click(within(screen.getByRole('group', { name: 'Use' })).getByRole('button', { name: 'Live only' }));
    expect(within(chat).getByText('Happy to share what I know about pay.')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('group', { name: 'Bot' })).getByRole('button', { name: 'Lexy' }));
    expect(within(chat).queryByText('Happy to share what I know about pay.')).toBeNull();
    expect(within(chat).getByText(COPY.tryCleared)).toBeInTheDocument();
    // The next try starts a new chat for Lexy.
    fireEvent.change(box(), { target: { value: 'Hi' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(api.tryBotKnowledge).toHaveBeenCalledTimes(2));
    expect(api.tryBotKnowledge.mock.calls[1][0]).toMatchObject({ bot: 'lexy', chat: [{ from: 'candidate', text: 'Hi' }] });
    await within(chat).findByText('Happy to share what I know about pay.');
    expect(within(chat).queryByText(COPY.tryCleared)).toBeNull();
  });

  it('the chat list itself is not a live region (his own words are not read back)', async () => {
    api.tryBotKnowledge.mockResolvedValue({ ...reply, dropped: [] });
    render(<TryItPanel jobs={jobs} />);
    fireEvent.change(box(), { target: { value: 'Hello' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await screen.findByText('Happy to share what I know about pay.');
    const chat = screen.getByRole('region', { name: 'Test chat' });
    expect(chat.querySelector('[aria-live]')).toBeNull();
    expect(screen.getByText(/^Reply: Happy to share/, { selector: 'p[aria-live]' })).toBeInTheDocument();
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
