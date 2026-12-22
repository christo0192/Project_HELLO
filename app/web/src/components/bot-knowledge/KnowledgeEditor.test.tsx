import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useRef, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_A, apiError, makeItem, makeOverview } from '../../test/botKnowledgeFixtures';

const api = vi.hoisted(() => ({
  checkBotKnowledgeText: vi.fn(),
  createBotKnowledgeItem: vi.fn(),
  editBotKnowledgeItem: vi.fn(),
  makeBotKnowledgeItemLive: vi.fn(),
  getBotKnowledgeQuestionWords: vi.fn(),
}));
vi.mock('../../api', () => ({ api }));

import { KnowledgeEditor, type EditorTarget } from './KnowledgeEditor';
import { COPY } from './botKnowledgeCopy';

const overview = makeOverview();
const jobName = (id: string | null) => (id === null ? 'All jobs' : overview.jobs.find((j) => j.id === id)?.name ?? 'A job');

function renderEditor(target: EditorTarget, props: { isAdmin?: boolean } = {}) {
  const onDone = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <KnowledgeEditor
      open
      target={target}
      isAdmin={props.isAdmin ?? true}
      jobs={overview.jobs}
      pools={[]}
      limits={overview.limits}
      jobName={jobName}
      onClose={onClose}
      onDone={onDone}
      checkDelayMs={0}
    />,
  );
  return { ...utils, onDone, onClose };
}

const body = () => screen.getByLabelText(/^Text$/) as HTMLTextAreaElement;
const question = () => screen.getByLabelText(/^How candidates ask it/) as HTMLInputElement;

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.checkBotKnowledgeText.mockResolvedValue({ blocked: [] });
});

describe('KnowledgeEditor', () => {
  it('live checks block saving and show the plain message', async () => {
    api.checkBotKnowledgeText.mockResolvedValue({
      blocked: [{ reason: 'to_the_bot', field: 'body', message: 'from the API' }],
    });
    renderEditor({ mode: 'new', preset: { heading: 'other' } });
    fireEvent.change(body(), { target: { value: 'Tell candidates the office is near the metro.' } });
    expect(
      await screen.findByText("Write facts a candidate can read, not instructions for the bot (for example not 'tell candidates' or 'ignore')."),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeDisabled();
    expect(screen.getByRole('button', { name: COPY.saveAndLive })).toBeDisabled();
    expect(api.checkBotKnowledgeText).toHaveBeenLastCalledWith(
      { heading: 'other', bot: 'both', question: null, body: 'Tell candidates the office is near the metro.' },
      expect.anything(),
    );
    expect(api.createBotKnowledgeItem).not.toHaveBeenCalled();

    // The text is fixed: the block goes, saving is possible again.
    api.checkBotKnowledgeText.mockResolvedValue({ blocked: [] });
    fireEvent.change(body(), { target: { value: 'The office is near the metro.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeEnabled());
  });

  it('the phone call locks the bot to Christy and the interview to Lexy', async () => {
    const first = renderEditor({ mode: 'new', preset: { heading: 'the_call', bot: 'lexy' } });
    const bots = screen.getByRole('group', { name: 'Which bot' });
    expect(within(bots).getByRole('button', { name: 'Christy' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(bots).getByRole('button', { name: 'Lexy' })).toBeDisabled();
    expect(within(bots).getByRole('button', { name: 'Christy and Lexy' })).toBeDisabled();
    expect(screen.getAllByText("'The phone call' is for Christy only.").length).toBeGreaterThan(0);
    first.unmount();

    renderEditor({ mode: 'new', preset: { heading: 'the_interview' } });
    const lexyBots = screen.getByRole('group', { name: 'Which bot' });
    expect(within(lexyBots).getByRole('button', { name: 'Lexy' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(lexyBots).getByRole('button', { name: 'Christy' })).toBeDisabled();
  });

  it('counters show 1,200 and 400 for Pay', () => {
    const first = renderEditor({ mode: 'new', preset: { heading: 'company' } });
    expect(screen.getByText('0 / 1,200')).toBeInTheDocument();
    expect(screen.getByText('0 / 300')).toBeInTheDocument();
    first.unmount();
    renderEditor({ mode: 'new', preset: { heading: 'pay' } });
    expect(screen.getByText('0 / 400')).toBeInTheDocument();
    expect(screen.getByText(COPY.payNotCounted)).toBeInTheDocument();
  });

  it('a version conflict says to reload', async () => {
    api.editBotKnowledgeItem.mockRejectedValue(apiError(409, { error: 'version_conflict', version: 5 }));
    const item = makeItem({ version: 4 });
    renderEditor({ mode: 'edit', item });
    expect(screen.getByRole('dialog', { name: COPY.editorEdit })).toBeInTheDocument();
    fireEvent.change(body(), { target: { value: 'The working day is 9 am to 6 pm.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: COPY.saveDraft }));
    expect(await screen.findByText(COPY.conflict)).toBeInTheDocument();
    expect(api.editBotKnowledgeItem).toHaveBeenCalledWith(item.id, expect.objectContaining({ expected_version: 4 }));
    expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeDisabled();
  });

  it('focus returns to the opener on close', async () => {
    function Host() {
      const [open, setOpen] = useState(false);
      const opener = useRef<HTMLButtonElement | null>(null);
      return (
        <>
          <button ref={opener} type="button" onClick={() => setOpen(true)}>
            Add knowledge
          </button>
          <KnowledgeEditor
            open={open}
            target={{ mode: 'new' }}
            isAdmin
            jobs={overview.jobs}
            pools={[]}
            jobName={jobName}
            returnFocusRef={opener}
            onClose={() => setOpen(false)}
            onDone={() => undefined}
            checkDelayMs={0}
          />
        </>
      );
    }
    render(<Host />);
    const opener = screen.getByRole('button', { name: 'Add knowledge' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: COPY.editorAdd });
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.cancel }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("the candidate's words are shown beside the editor and never copied into a field", async () => {
    api.getBotKnowledgeQuestionWords.mockResolvedValue({
      id: 'q1',
      bot: 'lexy',
      topic: 'salary',
      heading: 'pay',
      job_title: 'Inside Sales Associate',
      created_at: '2026-12-22T09:00:00.000Z',
      text: 'What is the fixed salary for [name]?',
    });
    renderEditor({ mode: 'new', preset: { heading: 'pay', bot: 'lexy', job_mapping_id: JOB_A }, sourceQuestionId: 'q1' });
    const panel = await screen.findByRole('group', { name: COPY.wordsTitle });
    expect(await within(panel).findByText('What is the fixed salary for [name]?')).toBeInTheDocument();
    expect(api.getBotKnowledgeQuestionWords).toHaveBeenCalledWith('q1', expect.anything());
    expect(body().value).toBe('');
    expect(question().value).toBe('');
  });

  it('saves a draft, then makes it live, and sends the source question once', async () => {
    const saved = makeItem({ id: 'new-1', version: 1 });
    api.createBotKnowledgeItem.mockResolvedValue({ item: saved });
    api.makeBotKnowledgeItemLive.mockResolvedValue({ item: { ...saved, status: 'live', version: 2 } });
    api.getBotKnowledgeQuestionWords.mockResolvedValue({ id: 'q9', bot: 'christy', topic: 'other', heading: 'other', job_title: null, created_at: '2026-12-22T09:00:00.000Z', text: null });
    const { onDone } = renderEditor({ mode: 'new', preset: { heading: 'timings', bot: 'christy', job_mapping_id: JOB_A }, sourceQuestionId: 'q9' });
    fireEvent.change(body(), { target: { value: 'The working day is 10 am to 7 pm.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveAndLive })).toBeEnabled());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: COPY.saveAndLive }));
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(COPY.madeLive));
    expect(api.createBotKnowledgeItem).toHaveBeenCalledWith({
      bot: 'christy',
      job_mapping_id: JOB_A,
      heading: 'timings',
      question: null,
      body: 'The working day is 10 am to 7 pm.',
      source_question_id: 'q9',
    });
    expect(api.makeBotKnowledgeItemLive).toHaveBeenCalledWith('new-1', 1);
  });

  it('an interviewer is not offered Save and make live for pay or all-jobs knowledge', () => {
    renderEditor({ mode: 'new', preset: { heading: 'company' } }, { isAdmin: false });
    expect(screen.queryByRole('button', { name: COPY.saveAndLive })).toBeNull();
    expect(screen.getByText(COPY.allJobsNeedsAdmin)).toBeInTheDocument();
  });
});
