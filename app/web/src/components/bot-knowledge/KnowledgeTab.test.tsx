import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_A, apiError, makeItem, makeOverview } from '../../test/botKnowledgeFixtures';

const api = vi.hoisted(() => ({
  listBotKnowledgeItems: vi.fn(),
  makeBotKnowledgeItemLive: vi.fn(),
  archiveBotKnowledgeItem: vi.fn(),
  getBotKnowledgeItemHistory: vi.fn(),
  restoreBotKnowledgeItem: vi.fn(),
}));
vi.mock('../../api', () => ({ api }));

import { KnowledgeTab, type KnowledgeTabProps } from './KnowledgeTab';
import { KnowledgeMeter } from './KnowledgeMeter';
import { COPY, STARTERS } from './botKnowledgeCopy';

const jobName = (id: string | null) => (id === null ? 'All jobs' : id === JOB_A ? 'Inside Sales Associate' : 'Another job');

function renderTab(props: Partial<KnowledgeTabProps> = {}) {
  const handlers = { onAdd: vi.fn(), onEdit: vi.fn(), onHistory: vi.fn(), onChanged: vi.fn(), onOpenSettings: vi.fn() };
  render(
    <KnowledgeTab overview={makeOverview()} isAdmin jobName={jobName} reloadKey={0} {...handlers} {...props} />,
  );
  return handlers;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
});

describe('KnowledgeTab', () => {
  it('groups cards by heading with counts', async () => {
    api.listBotKnowledgeItems.mockResolvedValue({
      items: [
        makeItem({ heading: 'timings', body: 'Ten to seven.' }),
        makeItem({ heading: 'timings', body: 'Saturdays are off.', status: 'live', live: { bot: 'christy', job_mapping_id: JOB_A, heading: 'timings', kind: 'note', question: null, body: 'Saturdays are off.', at: '2026-12-22T09:00:00.000Z', by_name: 'Sample Admin' } }),
        makeItem({ heading: 'company', question: 'Is this real?', body: 'We are a registered company.', status: 'live', has_changes: true, live: { bot: 'christy', job_mapping_id: JOB_A, heading: 'company', kind: 'qa', question: 'Is this real?', body: 'We are a company.', at: '2026-12-22T09:00:00.000Z', by_name: 'Sample Admin' } }),
      ],
      total: 3,
    });
    renderTab();
    const timings = await screen.findByRole('region', { name: 'Timings' });
    expect(within(timings).getAllByRole('article')).toHaveLength(2);
    expect(within(timings).getByText('2')).toBeInTheDocument();
    const company = screen.getByRole('region', { name: 'Company' });
    expect(within(company).getByText('Candidates ask: Is this real?')).toBeInTheDocument();
    expect(within(company).getByText('Live, with changes not live yet')).toBeInTheDocument();
    expect(within(timings).getByText('Draft')).toBeInTheDocument();
    expect(within(timings).getByText('Live')).toBeInTheDocument();
    // The rail: counts per heading; empty headings cannot be chosen.
    const rail = screen.getByRole('navigation', { name: 'Headings' });
    expect(within(rail).getByRole('button', { name: /Timings\s*2/ })).toBeEnabled();
    expect(within(rail).getByRole('button', { name: /^Pay\s*0$/ })).toBeDisabled();
    expect(api.listBotKnowledgeItems).toHaveBeenCalledWith({}, expect.anything());
  });

  it('shows the eight starter cards when empty and opens the editor with an empty text', async () => {
    api.listBotKnowledgeItems.mockResolvedValue({ items: [], total: 0 });
    const { onAdd } = renderTab({ overview: makeOverview({ counts: { draft: 0, live: 0, live_with_changes: 0, archived: 0 } }) });
    const list = await screen.findByRole('list', { name: 'Starting points' });
    const cards = within(list).getAllByRole('button');
    expect(cards).toHaveLength(8);
    expect(screen.getByText(COPY.emptyIntro)).toBeInTheDocument();
    fireEvent.click(cards[6]);
    expect(onAdd).toHaveBeenCalledTimes(1);
    const [opener, preset] = onAdd.mock.calls[0];
    expect(opener).toBe(cards[6]);
    expect(preset).toEqual({ heading: STARTERS[6].heading, question: STARTERS[6].question });
    expect(preset).not.toHaveProperty('body');
  });

  it('says nothing matches when a filter finds nothing but knowledge exists', async () => {
    api.listBotKnowledgeItems.mockResolvedValue({ items: [], total: 0 });
    renderTab();
    expect(await screen.findByText(COPY.noMatch)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Starting points' })).toBeNull();
  });

  it('an interviewer cannot make a pay or all-jobs item live', async () => {
    api.listBotKnowledgeItems.mockResolvedValue({
      items: [
        makeItem({ heading: 'pay', body: 'Pay text.', needs_admin: true }),
        makeItem({ heading: 'company', job_mapping_id: null, job_title: null, body: 'All-jobs text.', needs_admin: true, status: 'live', live: { bot: 'both', job_mapping_id: null, heading: 'company', kind: 'note', question: null, body: 'All-jobs text.', at: '2026-12-22T09:00:00.000Z', by_name: 'Sample Admin' } }),
        makeItem({ heading: 'timings', body: 'One-job text.' }),
      ],
      total: 3,
    });
    renderTab({ isAdmin: false });
    const pay = await screen.findByRole('region', { name: 'Pay' });
    expect(within(pay).getByRole('button', { name: /^Make live/ })).toBeDisabled();
    expect(within(pay).getByText(COPY.needsAdminNote)).toBeInTheDocument();
    const company = screen.getByRole('region', { name: 'Company' });
    expect(within(company).getByRole('button', { name: /^Archive/ })).toBeDisabled();
    expect(within(company).getByText(COPY.needsAdminNote)).toBeInTheDocument();
    const timings = screen.getByRole('region', { name: 'Timings' });
    expect(within(timings).getByRole('button', { name: /^Make live/ })).toBeEnabled();
    expect(within(timings).queryByText(COPY.needsAdminNote)).toBeNull();
  });

  it('make live asks first, says who will see it, and reports a full pool in words', async () => {
    const item = makeItem({ heading: 'timings', body: 'Ten to seven.', version: 2 });
    api.listBotKnowledgeItems.mockResolvedValue({ items: [item], total: 1 });
    api.makeBotKnowledgeItemLive.mockRejectedValue(
      apiError(422, { error: 'over_limit', reason: 'pool', bot: 'christy', job_mapping_id: JOB_A, items: 41, chars: 7900, max_items: 40, max_chars: 8000 }),
    );
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /^Make live/ }));
    const dialog = screen.getByRole('dialog', { name: 'Make this live?' });
    expect(dialog).toHaveTextContent('Christy uses this with candidates for Inside Sales Associate, from the next reply.');
    expect(api.makeBotKnowledgeItemLive).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make live' }));
    expect(
      await screen.findByText(
        'Too much knowledge for Christy, Inside Sales Associate: 41 of 40 items, 7,900 of 8,000 characters. Archive or shorten something for this bot and job first.',
      ),
    ).toBeInTheDocument();
    expect(api.makeBotKnowledgeItemLive).toHaveBeenCalledWith(item.id, 2);
  });

  it('a Pay card says pay is switched off, with a way to Settings for an admin only', async () => {
    const pay = makeItem({ heading: 'pay', body: 'Fixed pay is 3.5 to 5 LPA.', needs_admin: true });
    api.listBotKnowledgeItems.mockResolvedValue({ items: [pay, makeItem({ heading: 'timings' })], total: 2 });
    const { onOpenSettings } = renderTab();
    const section = await screen.findByRole('region', { name: 'Pay' });
    expect(within(section).getByText(COPY.payOff)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Timings' })).queryByText(COPY.payOff)).toBeNull();
    fireEvent.click(within(section).getByRole('button', { name: COPY.changeInSettings }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    // Make live asks with the same warning.
    fireEvent.click(within(section).getByRole('button', { name: /^Make live/ }));
    expect(screen.getByRole('dialog', { name: 'Make this live?' })).toHaveTextContent(COPY.payOff);
  });

  it('an interviewer sees the pay line without a Settings button; with pay on, no line', async () => {
    const pay = makeItem({ heading: 'pay', body: 'Fixed pay is 3.5 to 5 LPA.', needs_admin: true });
    api.listBotKnowledgeItems.mockResolvedValue({ items: [pay], total: 1 });
    const first = render(
      <KnowledgeTab overview={makeOverview()} isAdmin={false} jobName={jobName} reloadKey={0} onAdd={vi.fn()} onEdit={vi.fn()} onHistory={vi.fn()} onChanged={vi.fn()} onOpenSettings={vi.fn()} />,
    );
    const section = await screen.findByRole('region', { name: 'Pay' });
    expect(within(section).getByText(new RegExp(COPY.payOffTeamHint))).toBeInTheDocument();
    expect(within(section).queryByRole('button', { name: COPY.changeInSettings })).toBeNull();
    first.unmount();
    renderTab({ overview: makeOverview({ settings: { ...makeOverview().settings, pay_allowed: true } }) });
    expect(await screen.findByRole('region', { name: 'Pay' })).not.toHaveTextContent(COPY.payOff);
  });

  it('archive asks first, then the list reads again and focus goes to Add knowledge', async () => {
    const item = makeItem({ heading: 'timings', body: 'Ten to seven.', version: 4 });
    api.listBotKnowledgeItems.mockResolvedValueOnce({ items: [item], total: 1 }).mockResolvedValue({ items: [], total: 0 });
    api.archiveBotKnowledgeItem.mockResolvedValue({ item: { ...item, status: 'archived', version: 5 } });
    const onChanged = vi.fn();
    const { rerender } = render(
      <KnowledgeTab overview={makeOverview()} isAdmin jobName={jobName} reloadKey={0} onAdd={vi.fn()} onEdit={vi.fn()} onHistory={vi.fn()} onChanged={onChanged} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Archive: Ten to seven/ }));
    const dialog = screen.getByRole('dialog', { name: 'Archive this knowledge?' });
    expect(dialog).toHaveTextContent('tick Show archived and press Restore');
    expect(api.archiveBotKnowledgeItem).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(api.archiveBotKnowledgeItem).toHaveBeenCalledWith(item.id, 4));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(COPY.archived));
    // The page bumps the reload key; the card is gone and everything left is archived.
    rerender(
      <KnowledgeTab
        overview={makeOverview({ counts: { draft: 0, live: 0, live_with_changes: 0, archived: 1 } })}
        isAdmin
        jobName={jobName}
        reloadKey={1}
        onAdd={vi.fn()}
        onEdit={vi.fn()}
        onHistory={vi.fn()}
        onChanged={onChanged}
      />,
    );
    expect(await screen.findByText(COPY.allArchived)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: COPY.addKnowledge })).toHaveFocus());
  });

  it('everything archived: says so, and Show archived brings the cards back with Restore', async () => {
    const archived = makeItem({ heading: 'company', body: 'We are a registered company.', status: 'archived', version: 6 });
    api.listBotKnowledgeItems.mockImplementation(async (q: { archived?: boolean }) =>
      q.archived ? { items: [archived], total: 1 } : { items: [], total: 0 },
    );
    renderTab({ overview: makeOverview({ counts: { draft: 0, live: 0, live_with_changes: 0, archived: 1 } }) });
    expect(await screen.findByText(COPY.allArchived)).toBeInTheDocument();
    expect(screen.getByText(COPY.allArchivedHint)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Starting points' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: COPY.showArchivedButton }));
    expect(screen.getByRole('checkbox', { name: COPY.showArchived })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: COPY.showArchived })).toHaveFocus();
    const card = await screen.findByRole('article', { name: /Company: We are a registered company/ });
    expect(within(card).getByRole('button', { name: /^Restore: / })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /^History: / })).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /^Edit/ })).toBeNull();
  });

  it('restore from an archived card is two clicks: Restore, then confirm', async () => {
    const archived = makeItem({ heading: 'company', body: 'We are a registered company.', status: 'archived', version: 6 });
    api.listBotKnowledgeItems.mockResolvedValue({ items: [archived], total: 1 });
    api.getBotKnowledgeItemHistory.mockResolvedValue({ items: [{ id: 'rev-archive', item_id: archived.id, item_version: 6 }], next_cursor: null });
    api.restoreBotKnowledgeItem.mockResolvedValue({ item: { ...archived, status: 'draft', version: 7 } });
    const { onChanged } = renderTab({ overview: makeOverview({ counts: { draft: 0, live: 0, live_with_changes: 0, archived: 1 } }) });
    fireEvent.click(await screen.findByRole('checkbox', { name: COPY.showArchived }));
    fireEvent.click(await screen.findByRole('button', { name: /^Restore: We are a registered company/ }));
    const dialog = screen.getByRole('dialog', { name: COPY.restoreCardTitle });
    expect(dialog).toHaveTextContent(COPY.restoreCardBody);
    expect(api.restoreBotKnowledgeItem).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.restoreCardConfirm }));
    await waitFor(() => expect(api.restoreBotKnowledgeItem).toHaveBeenCalledWith(archived.id, 'rev-archive', 6));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(COPY.restored));
  });

  it('a version conflict on a card says the list was reloaded, and reloads it', async () => {
    const item = makeItem({ heading: 'timings', body: 'Ten to seven.', version: 2 });
    api.listBotKnowledgeItems.mockResolvedValue({ items: [item], total: 1 });
    api.makeBotKnowledgeItemLive.mockRejectedValue(apiError(409, { error: 'version_conflict', version: 3 }));
    const { onChanged } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /^Make live/ }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Make live' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.changedReloaded);
    expect(screen.queryByText(/while you were editing/)).toBeNull();
    expect(onChanged).toHaveBeenCalledWith(null);
    await waitFor(() => expect(api.listBotKnowledgeItems).toHaveBeenCalledTimes(2));
    // Focus goes back to the card once the list has read again.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Edit: Ten to seven/ })).toHaveFocus());

    // Archive and a 404 get their own words too.
    api.archiveBotKnowledgeItem.mockRejectedValue(apiError(409, { error: 'version_conflict', version: 3 }));
    fireEvent.click(screen.getByRole('button', { name: /^Archive: / }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(api.listBotKnowledgeItems).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('alert')).toHaveTextContent(COPY.changedReloaded);
  });

  it('two notes under one heading have different button names', async () => {
    api.listBotKnowledgeItems.mockResolvedValue({
      items: [makeItem({ heading: 'company', body: 'We are a registered company.' }), makeItem({ heading: 'company', body: 'We have offices in three cities.' })],
      total: 2,
    });
    renderTab();
    const section = await screen.findByRole('region', { name: 'Company' });
    const edits = within(section).getAllByRole('button', { name: /^Edit: / }).map((b) => b.getAttribute('aria-label'));
    expect(edits).toEqual(['Edit: We are a registered company.', 'Edit: We have offices in three cities.']);
    expect(within(section).getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual([
      'Company: We are a registered company.',
      'Company: We have offices in three cities.',
    ]);
  });

  it('on a phone the heading jump list is not above the cards (only the meter is)', async () => {
    api.listBotKnowledgeItems.mockResolvedValue({ items: [makeItem()], total: 1 });
    renderTab();
    await screen.findByRole('region', { name: 'Timings' });
    expect(screen.getByRole('navigation', { name: 'Headings', hidden: true }).className).toMatch(/\bhidden\b.*\blg:block\b/);
  });

  it('shows the error panel and retries the list', async () => {
    api.listBotKnowledgeItems.mockRejectedValueOnce(apiError(500)).mockResolvedValue({ items: [makeItem()], total: 1 });
    renderTab();
    expect(await screen.findByText(COPY.listFailed)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Timings' })).toBeInTheDocument());
  });
});

describe('KnowledgeMeter', () => {
  const limits = { max_items: 40, max_chars: 8000 };
  it('the meter turns amber at 80 percent and red at the cap', () => {
    const { rerender, container } = render(
      <KnowledgeMeter pools={[{ bot: 'christy', job_mapping_id: JOB_A, items: 31, chars: 1000 }]} limits={limits} bot="christy" job={JOB_A} jobName={jobName} />,
    );
    expect(container.querySelector('[data-level]')).toHaveAttribute('data-level', 'ok');
    expect(screen.getByText('Christy, Inside Sales Associate: 31 of 40 items, 1,000 of 8,000 characters')).toBeInTheDocument();
    rerender(<KnowledgeMeter pools={[{ bot: 'christy', job_mapping_id: JOB_A, items: 32, chars: 1000 }]} limits={limits} bot="christy" job={JOB_A} jobName={jobName} />);
    expect(container.querySelector('[data-level]')).toHaveAttribute('data-level', 'warn');
    expect(screen.getByText('Nearly full.')).toBeInTheDocument();
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '80');
    rerender(<KnowledgeMeter pools={[{ bot: 'christy', job_mapping_id: JOB_A, items: 12, chars: 8000 }]} limits={limits} bot="christy" job={JOB_A} jobName={jobName} />);
    expect(container.querySelector('[data-level]')).toHaveAttribute('data-level', 'full');
    expect(screen.getByText(COPY.meterFull)).toBeInTheDocument();
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '100');
  });

  it('shows the fullest pool for all bots or all jobs', () => {
    render(
      <KnowledgeMeter
        pools={[
          { bot: 'christy', job_mapping_id: JOB_A, items: 3, chars: 400 },
          { bot: 'lexy', job_mapping_id: JOB_A, items: 5, chars: 5410 },
        ]}
        limits={limits}
        bot="all"
        job={null}
        jobName={jobName}
      />,
    );
    expect(screen.getByText('Fullest: Lexy, Inside Sales Associate: 5 of 40 items, 5,410 of 8,000 characters')).toBeInTheDocument();
    expect(screen.getByText(COPY.payNotCounted)).toBeInTheDocument();
  });
});
