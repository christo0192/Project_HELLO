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
  listBotKnowledgeItems: vi.fn(),
}));
vi.mock('../../api', () => ({ api }));

import { KnowledgeEditor, type EditorTarget } from './KnowledgeEditor';
import { COPY } from './botKnowledgeCopy';

const overview = makeOverview();
const jobName = (id: string | null) => (id === null ? 'All jobs' : overview.jobs.find((j) => j.id === id)?.name ?? 'A job');

function renderEditor(target: EditorTarget, props: { isAdmin?: boolean; payAllowed?: boolean } = {}) {
  const onDone = vi.fn();
  const onClose = vi.fn();
  const onChanged = vi.fn();
  const utils = render(
    <KnowledgeEditor
      open
      target={target}
      isAdmin={props.isAdmin ?? true}
      payAllowed={props.payAllowed ?? true}
      onChanged={onChanged}
      jobs={overview.jobs}
      pools={[]}
      limits={overview.limits}
      jobName={jobName}
      onClose={onClose}
      onDone={onDone}
      checkDelayMs={0}
    />,
  );
  return { ...utils, onDone, onClose, onChanged };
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

  it('a version conflict offers Load their version, keeps my text to copy, and saving works again', async () => {
    api.editBotKnowledgeItem.mockRejectedValueOnce(apiError(409, { error: 'version_conflict', version: 5 }));
    const item = makeItem({ version: 4 });
    const theirs = makeItem({ id: item.id, version: 5, body: 'The working day is 10 am to 6 pm.' });
    api.listBotKnowledgeItems.mockResolvedValue({ items: [makeItem(), theirs], total: 2 });
    const { onChanged } = renderEditor({ mode: 'edit', item });
    expect(screen.getByRole('dialog', { name: COPY.editorEdit })).toBeInTheDocument();
    fireEvent.change(body(), { target: { value: 'The working day is 9 am to 6 pm.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: COPY.saveDraft }));
    expect(await screen.findByText(COPY.conflict)).toBeInTheDocument();
    expect(api.editBotKnowledgeItem).toHaveBeenCalledWith(item.id, expect.objectContaining({ expected_version: 4 }));
    expect(onChanged).toHaveBeenCalled();
    // Saving waits, but the way out is a live button.
    expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeDisabled();
    const load = screen.getByRole('button', { name: COPY.loadTheirs });
    expect(load).toBeEnabled();
    fireEvent.click(load);
    expect(await screen.findByText(COPY.theirsLoaded)).toBeInTheDocument();
    expect(api.listBotKnowledgeItems).toHaveBeenCalledWith({ archived: true });
    expect(body().value).toBe('The working day is 10 am to 6 pm.');
    const mine = screen.getByRole('group', { name: COPY.yourText });
    expect(within(mine).getByText('The working day is 9 am to 6 pm.')).toBeInTheDocument();
    // Their version is the new base: a save sends its version.
    api.editBotKnowledgeItem.mockResolvedValue({ item: { ...theirs, version: 6 } });
    fireEvent.change(body(), { target: { value: 'The working day is 9 am to 6 pm.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: COPY.saveDraft }));
    await waitFor(() => expect(api.editBotKnowledgeItem).toHaveBeenLastCalledWith(item.id, expect.objectContaining({ expected_version: 5 })));
  });

  it('when their version cannot be loaded, it says so and the button stays to try again', async () => {
    api.editBotKnowledgeItem.mockRejectedValue(apiError(409, { error: 'version_conflict', version: 5 }));
    api.listBotKnowledgeItems.mockRejectedValue(apiError(503, { error: 'knowledge_unavailable' }));
    renderEditor({ mode: 'edit', item: makeItem({ version: 4 }) });
    fireEvent.change(body(), { target: { value: 'The working day is 9 am to 6 pm.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: COPY.saveDraft }));
    fireEvent.click(await screen.findByRole('button', { name: COPY.loadTheirs }));
    expect(await screen.findByText(COPY.loadTheirsFailed)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: COPY.loadTheirs })).toBeEnabled();
    expect(screen.getByRole('button', { name: COPY.cancel })).toBeEnabled();
  });

  it('with Pay chosen and pay switched off, the editor says so', () => {
    const first = renderEditor({ mode: 'new', preset: { heading: 'pay' } }, { payAllowed: false });
    expect(screen.getByText(new RegExp(COPY.payOff))).toHaveTextContent(COPY.payOffAdminHint);
    first.unmount();
    const second = renderEditor({ mode: 'new', preset: { heading: 'pay' } }, { payAllowed: false, isAdmin: false });
    expect(screen.getByText(new RegExp(COPY.payOff))).toHaveTextContent(COPY.payOffTeamHint);
    second.unmount();
    renderEditor({ mode: 'new', preset: { heading: 'company' } }, { payAllowed: false });
    expect(screen.queryByText(new RegExp(COPY.payOff))).toBeNull();
  });

  it('save works, then make live fails: the words fit the status, and a second press edits, never adds', async () => {
    const saved = makeItem({ id: 'new-2', version: 1, job_mapping_id: JOB_A });
    api.createBotKnowledgeItem.mockResolvedValue({ item: saved });
    api.makeBotKnowledgeItemLive.mockRejectedValueOnce(
      apiError(422, { error: 'over_limit', reason: 'pool', bot: 'christy', job_mapping_id: JOB_A, items: 41, chars: 7000, max_items: 40, max_chars: 8000 }),
    );
    const { onChanged, onDone } = renderEditor({ mode: 'new', preset: { heading: 'timings', bot: 'christy', job_mapping_id: JOB_A } });
    fireEvent.change(body(), { target: { value: 'The working day is 10 am to 7 pm.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveAndLive })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: COPY.saveAndLive }));
    expect(
      await screen.findByText(
        `${COPY.saved} Too much knowledge for Christy, Inside Sales Associate: 41 of 40 items, 7,000 of 8,000 characters. Archive or shorten something for this bot and job first.`,
      ),
    ).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    // The editor is now an edit of the saved item.
    expect(screen.getByRole('dialog', { name: COPY.editorEdit })).toBeInTheDocument();
    api.editBotKnowledgeItem.mockResolvedValue({ item: { ...saved, version: 2 } });
    api.makeBotKnowledgeItemLive.mockRejectedValueOnce(apiError(403, { error: 'forbidden_scope', needs: 'admin' }));
    fireEvent.click(screen.getByRole('button', { name: COPY.saveAndLive }));
    expect(await screen.findByText(`${COPY.saved} ${COPY.forbiddenScope}`)).toBeInTheDocument();
    expect(api.createBotKnowledgeItem).toHaveBeenCalledTimes(1);
    expect(api.editBotKnowledgeItem).toHaveBeenCalledWith('new-2', expect.objectContaining({ expected_version: 1 }));
  });

  it('a live item saved with make live failing says the bots keep the live text', async () => {
    const live = makeItem({
      version: 3,
      status: 'live',
      live: { bot: 'christy', job_mapping_id: JOB_A, heading: 'timings', kind: 'note', question: null, body: 'Old.', at: '2026-12-22T09:00:00.000Z', by_name: null },
    });
    api.editBotKnowledgeItem.mockResolvedValue({ item: { ...live, version: 4, has_changes: true } });
    api.makeBotKnowledgeItemLive.mockRejectedValue(new TypeError('Failed to fetch'));
    renderEditor({ mode: 'edit', item: live });
    fireEvent.change(body(), { target: { value: 'The working day is 9 am to 6 pm.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveAndLive })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: COPY.saveAndLive }));
    const alert = await screen.findByText(new RegExp(`^${COPY.savedLiveChanges}`));
    expect(alert).not.toHaveTextContent(COPY.saved);
  });

  it('a 422 from the server when the live check had not answered shows the reasons', async () => {
    api.checkBotKnowledgeText.mockRejectedValue(new TypeError('Failed to fetch'));
    api.createBotKnowledgeItem.mockRejectedValue(apiError(422, { error: 'blocked_text', reasons: [{ reason: 'promise', field: 'body', message: 'x' }] }));
    renderEditor({ mode: 'new', preset: { heading: 'other' } });
    fireEvent.change(body(), { target: { value: 'Everyone gets a call within a day.' } });
    expect(await screen.findByText(COPY.checkFailed)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: COPY.saveDraft }));
    expect(await screen.findByText(/This promises something/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeDisabled();
  });

  it("the database's candidate-name refusal and an answered question get their own words", async () => {
    api.getBotKnowledgeQuestionWords.mockResolvedValue({ id: 'q1', bot: 'lexy', topic: 'salary', heading: 'pay', job_title: null, created_at: '2026-12-22T09:00:00.000Z', text: null });
    api.createBotKnowledgeItem.mockRejectedValueOnce(
      apiError(422, { error: 'blocked_text', reasons: [{ reason: 'person_name', field: 'body', message: 'x', about: 'candidate_name' }] }),
    );
    renderEditor({ mode: 'new', preset: { heading: 'other', bot: 'lexy' }, sourceQuestionId: 'q1' });
    fireEvent.change(body(), { target: { value: 'Asha, the office is near the metro.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: COPY.saveDraft }));
    expect(await screen.findByText(COPY.candidateName)).toBeInTheDocument();
    expect(screen.queryByText(/someone on the team/)).toBeNull();

    api.createBotKnowledgeItem.mockRejectedValueOnce(apiError(404, { error: 'not_found', what: 'question' }));
    fireEvent.change(body(), { target: { value: 'The office is near the metro.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.saveDraft })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: COPY.saveDraft }));
    expect(await screen.findByText(COPY.questionGone)).toBeInTheDocument();
  });

  it('Escape asks before throwing away typed text; nothing typed closes at once', async () => {
    const { onClose } = renderEditor({ mode: 'new', preset: { heading: 'other' } });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.change(body(), { target: { value: 'The office is near the metro.' } });
    fireEvent.keyDown(document, { key: 'Escape' });
    const ask = screen.getByRole('dialog', { name: COPY.discardTitle });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(within(ask).getByRole('button', { name: COPY.keepWriting }));
    expect(screen.queryByRole('dialog', { name: COPY.discardTitle })).toBeNull();
    expect(body().value).toBe('The office is near the metro.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: COPY.discardTitle })).getByRole('button', { name: COPY.discardConfirm }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
  });

  it('the question field stops at 300 characters and nothing over a limit is sent to the check', async () => {
    renderEditor({ mode: 'new', preset: { heading: 'pay' } });
    expect(question()).toHaveAttribute('maxLength', '300');
    fireEvent.change(question(), { target: { value: 'q'.repeat(320) } });
    expect(question().value).toHaveLength(300);
    expect(screen.getByText('300 / 300')).toBeInTheDocument();
    // Pay allows 400 characters of text: 450 is refused in the field, never sent to the check.
    api.checkBotKnowledgeText.mockClear();
    fireEvent.change(body(), { target: { value: 'p'.repeat(450) } });
    expect(screen.getByText('At most 400 characters for Pay. Shorten the text.')).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(api.checkBotKnowledgeText).not.toHaveBeenCalled();
    expect(screen.queryByText(COPY.checkFailed)).toBeNull();
  });

  it('the meter line waits for text and reads with a colon; an admin is not told an admin makes it live', async () => {
    render(
      <KnowledgeEditor
        open
        target={{ mode: 'new', preset: { heading: 'timings', bot: 'christy', job_mapping_id: JOB_A, question: 'What are the working hours?' } }}
        isAdmin
        jobs={overview.jobs}
        pools={[{ bot: 'christy', job_mapping_id: JOB_A, items: 14, chars: 3000 }]}
        limits={overview.limits}
        jobName={jobName}
        onClose={() => undefined}
        onDone={() => undefined}
        checkDelayMs={0}
      />,
    );
    expect(screen.queryByText(/^This would make/)).toBeNull();
    fireEvent.change(body(), { target: { value: 'x'.repeat(100) } });
    expect(screen.getByText('This would make Christy, Inside Sales Associate: 15 of 40 items, 3,127 of 8,000 characters.')).toBeInTheDocument();
    expect(screen.queryByText(COPY.allJobsNeedsAdmin)).toBeNull();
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
