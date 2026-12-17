/**
 * Calibration slice 1 (item 5): the choices card and its page-side rules.
 *   - the card is checked in full (`parseChoicesCard`): anything this page cannot draw is null;
 *   - real radio buttons / checkboxes named by their labels and described by their descriptions, a
 *     "Something else" field, "Send answer" only once every question is answered;
 *   - the answer is sent as `{message_id, answers}` with the preview in the server's words; a refusal is
 *     shown on the card and leaves it open; once sent (or answered / settled by later messages) it is locked;
 *   - the state from the messages after it is the same rule as the server's.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ChoicesCard } from '../cards/ChoicesCard';
import { answerOf, answerPreview, CHOICES_COPY, choicesStateOf, parseChoicesCard } from '../../../lib/hiku/choices';
import { workingView } from '../../../lib/hiku/working';

const RAW = {
  type: 'choices',
  v: 1,
  questions: [
    {
      header: 'Which job',
      question: 'Which job do you mean?',
      multi_select: false,
      options: [
        { label: 'Customer Success Associate', description: 'Live, Christy is calling' },
        { label: 'Data Analyst', description: 'Paused' },
      ],
    },
    {
      header: 'Who',
      question: 'Which people?',
      multi_select: true,
      options: [
        { label: 'In process', description: 'Not scored yet' },
        { label: 'Selects', description: 'Christy said Select' },
      ],
    },
  ],
};

describe('parseChoicesCard', () => {
  it('reads the server card, and refuses anything it cannot draw', () => {
    expect(parseChoicesCard(RAW)?.questions).toHaveLength(2);
    const bad = [
      null,
      { ...RAW, v: 2 },
      { ...RAW, questions: [] },
      { ...RAW, questions: [{ ...RAW.questions[0], options: [RAW.questions[0].options[0]] }] },
      { ...RAW, questions: [{ ...RAW.questions[0], multi_select: 'no' }] },
      { ...RAW, questions: [{ ...RAW.questions[0], header: 'x'.repeat(31) }] },
    ];
    for (const b of bad) expect(parseChoicesCard(b)).toBeNull();
  });

  it('state from the messages after it: open, answered by its answer, settled by any other message', () => {
    expect(choicesStateOf('m1', [])).toBe('open');
    expect(choicesStateOf('m1', [{ author: 'user', card: { type: 'choices_answer', message_id: 'm1' } }])).toBe('answered');
    expect(choicesStateOf('m1', [{ author: 'user', card: null }])).toBe('settled');
    expect(choicesStateOf('m1', [{ author: 'hiku', card: RAW }])).toBe('settled');
    expect(answerOf({ type: 'choices_answer', message_id: 'm1', answers: [{ header: 'Who', picked: ['Selects'], other: null }] })).toEqual([{ header: 'Who', picked: ['Selects'], other: null }]);
  });

  it('the preview is written as the server writes it', () => {
    const card = parseChoicesCard(RAW)!;
    expect(answerPreview(card, [{ picked: [1], other: null }, { picked: [1, 0], other: ' the  US ones ' }])).toBe('Which job: Data Analyst\nWho: In process, Selects, something else: the US ones');
  });
});

describe('ChoicesCard', () => {
  const card = parseChoicesCard(RAW)!;

  it('real radios and checkboxes with descriptions; Send only when every question is answered; the answer goes as indexes', async () => {
    const onAnswer = vi.fn(async () => undefined);
    render(<ChoicesCard messageId="m1" card={card} state="open" onAnswer={onAnswer} />);
    expect(screen.getByRole('region', { name: CHOICES_COPY.heading })).toBeTruthy();
    const job = screen.getByRole('group', { name: /Which job/ });
    expect(job).toBeTruthy();
    const send = screen.getByRole('button', { name: CHOICES_COPY.send });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    const radio = screen.getByRole('radio', { name: /Data Analyst/ });
    expect(radio.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(radio.getAttribute('aria-describedby')!)?.textContent).toBe('Paused');
    await userEvent.click(radio);
    expect((send as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('checkbox', { name: /Selects/ }));
    await userEvent.click(screen.getAllByRole('checkbox', { name: 'Something else' })[0]);
    await userEvent.type(screen.getByRole('textbox', { name: 'Who: Something else' }), 'the US ones');
    expect((send as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(send);
    expect(onAnswer).toHaveBeenCalledWith(
      { message_id: 'm1', answers: [{ picked: [1] }, { picked: [1], other: 'the US ones' }] },
      'Which job: Data Analyst\nWho: Selects, something else: the US ones',
    );
    // Locked once sent: no more controls, the status says so.
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(CHOICES_COPY.answered);
  });

  it('a single choice and "Something else" exclude each other', async () => {
    render(<ChoicesCard messageId="m1" card={card} state="open" onAnswer={async () => undefined} />);
    await userEvent.click(screen.getByRole('radio', { name: /Data Analyst/ }));
    await userEvent.click(screen.getAllByRole('radio', { name: 'Something else' })[0]);
    expect((screen.getByRole('radio', { name: /Data Analyst/ }) as HTMLInputElement).checked).toBe(false);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Which job: Something else');
  });

  it('a refused answer is said on the card and the card stays open', async () => {
    render(<ChoicesCard messageId="m1" card={card} state="open" onAnswer={async () => { throw new Error('Those choices were already answered. Type your answer instead.'); }} />);
    await userEvent.click(screen.getByRole('radio', { name: /Customer Success/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /In process/ }));
    await userEvent.click(screen.getByRole('button', { name: CHOICES_COPY.send }));
    expect(screen.getByRole('alert').textContent).toContain('already answered');
    expect(screen.getByRole('radio', { name: /Customer Success/ })).toBeTruthy();
  });

  it('answered and settled cards show no controls; the answer is shown; reload state comes from the messages', () => {
    const { rerender } = render(<ChoicesCard messageId="m1" card={card} state="answered" answer={[{ header: 'Which job', picked: ['Data Analyst'], other: null }, { header: 'Who', picked: [], other: 'the US ones' }]} onAnswer={async () => undefined} />);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: CHOICES_COPY.send })).toBeNull();
    expect(screen.getByText('Data Analyst')).toBeTruthy();
    expect(screen.getByText('something else: the US ones')).toBeTruthy();
    rerender(<ChoicesCard messageId="m1" card={card} state="settled" onAnswer={async () => undefined} />);
    expect(screen.getByRole('status').textContent).toBe(CHOICES_COPY.settled);
  });

  it('cannot send while a turn runs', async () => {
    render(<ChoicesCard messageId="m1" card={card} state="open" canSend={false} onAnswer={async () => undefined} />);
    await userEvent.click(screen.getByRole('radio', { name: /Data Analyst/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /Selects/ }));
    expect((screen.getByRole('button', { name: CHOICES_COPY.send }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('the status line (item 4)', () => {
  it('shows what Hiku wrote beside the call instead of the tool label when the server sent it', () => {
    expect(workingView({ status: { kind: 'tool', label: 'Reading where everyone in the job is', note: 'Checking the job.' }, elapsedMs: 0, canStop: true, stopping: false, plain: null }).text).toBe('Checking the job.');
    expect(workingView({ status: { kind: 'tool', label: 'Reading the agents' }, elapsedMs: 0, canStop: true, stopping: false, plain: null }).text).toBe('Reading the agents');
  });
});
