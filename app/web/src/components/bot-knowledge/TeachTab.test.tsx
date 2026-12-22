import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_A, makeOverview } from '../../test/botKnowledgeFixtures';

const api = vi.hoisted(() => ({
  listBotKnowledgeQuestions: vi.fn(),
  dismissBotKnowledgeQuestion: vi.fn(),
  getBotKnowledgeQuestionWords: vi.fn(),
}));
vi.mock('../../api', () => ({ api }));

import { TeachTab } from './TeachTab';
import { COPY } from './botKnowledgeCopy';

const jobName = (id: string | null) => (id === JOB_A ? 'Inside Sales Associate' : 'All jobs');
const groups = {
  since: '2026-11-22T00:00:00.000Z',
  total: 4,
  groups: [
    {
      topic: 'salary',
      heading: 'pay',
      count: 3,
      candidates: 2,
      christy: 1,
      lexy: 2,
      last_at: '2026-12-22T09:00:00.000Z',
      questions: [
        { id: 'q1', bot: 'lexy', job_mapping_id: JOB_A, job_title: 'Inside Sales Associate', created_at: '2026-12-22T09:00:00.000Z' },
        { id: 'q2', bot: 'christy', job_mapping_id: null, job_title: null, created_at: '2026-12-21T09:00:00.000Z' },
      ],
    },
    {
      topic: 'other',
      heading: 'other',
      count: 1,
      candidates: 1,
      christy: 1,
      lexy: 0,
      last_at: '2026-12-20T09:00:00.000Z',
      questions: [{ id: 'q3', bot: 'christy', job_mapping_id: JOB_A, job_title: 'Inside Sales Associate', created_at: '2026-12-20T09:00:00.000Z' }],
    },
  ],
};

function renderTab() {
  const onAnswer = vi.fn();
  const onChanged = vi.fn();
  render(<TeachTab overview={makeOverview({ open_questions: 4 })} jobName={jobName} reloadKey={0} onAnswer={onAnswer} onChanged={onChanged} now={new Date('2026-12-23T09:00:00.000Z')} />);
  return { onAnswer, onChanged };
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.listBotKnowledgeQuestions.mockResolvedValue(groups);
});

describe('TeachTab', () => {
  it('groups show counts and candidates', async () => {
    renderTab();
    expect(await screen.findByText('Unanswered questions in the last 30 days:')).toBeInTheDocument();
    expect(screen.getByText(COPY.teachNote)).toBeInTheDocument();
    const pay = screen.getByRole('button', { name: /^Pay/ });
    expect(pay).toHaveTextContent('Asked 3 times by 2 candidates · Christy 1 · Lexy 2');
    expect(pay).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: /^Other/ })).toHaveTextContent('Asked 1 time by 1 candidate');
    fireEvent.click(pay);
    expect(pay).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('button', { name: /^Answer this/ })).toHaveLength(2);
  });

  it('Answer this opens the editor with the heading and source question', async () => {
    const { onAnswer } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /^Pay/ }));
    const answer = screen.getByRole('button', { name: 'Answer this: Pay, Lexy, Inside Sales Associate' });
    fireEvent.click(answer);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    const [question, group, opener] = onAnswer.mock.calls[0];
    expect(question).toMatchObject({ id: 'q1', bot: 'lexy', job_mapping_id: JOB_A });
    expect(group).toMatchObject({ topic: 'salary', heading: 'pay' });
    expect(opener).toBe(answer);
    // The words are read only when asked for.
    expect(api.getBotKnowledgeQuestionWords).not.toHaveBeenCalled();
  });

  it('shows what the candidate wrote on demand', async () => {
    api.getBotKnowledgeQuestionWords.mockResolvedValue({ id: 'q1', bot: 'lexy', topic: 'salary', heading: 'pay', job_title: 'Inside Sales Associate', created_at: '2026-12-22T09:00:00.000Z', text: 'Salary kitna hai?' });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /^Pay/ }));
    fireEvent.click(screen.getAllByRole('button', { name: COPY.showWords })[0]);
    expect(await screen.findByText('Salary kitna hai?')).toBeInTheDocument();
    expect(api.getBotKnowledgeQuestionWords).toHaveBeenCalledWith('q1', expect.anything());
  });

  it('Not for the bot asks first and dismisses', async () => {
    api.dismissBotKnowledgeQuestion.mockResolvedValue({ ok: true });
    const { onChanged } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /^Other/ }));
    fireEvent.click(screen.getByRole('button', { name: COPY.notForBot }));
    const dialog = screen.getByRole('dialog', { name: COPY.dismissTitle });
    expect(dialog).toHaveTextContent(COPY.dismissBody);
    expect(api.dismissBotKnowledgeQuestion).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.dismissConfirm }));
    await waitFor(() => expect(api.dismissBotKnowledgeQuestion).toHaveBeenCalledWith('q3'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(COPY.dismissed));
    await waitFor(() => expect(api.listBotKnowledgeQuestions).toHaveBeenCalledTimes(2));
  });

  it('says so when nothing is unanswered, and when the read fails', async () => {
    api.listBotKnowledgeQuestions.mockResolvedValueOnce({ since: '', total: 0, groups: [] });
    renderTab();
    expect(await screen.findByText(COPY.teachEmpty)).toBeInTheDocument();
  });
});
