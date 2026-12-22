import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_A, apiError, makeItem, makeOverview } from '../../test/botKnowledgeFixtures';

const api = vi.hoisted(() => ({
  listBotKnowledgeItems: vi.fn(),
  makeBotKnowledgeItemLive: vi.fn(),
  archiveBotKnowledgeItem: vi.fn(),
}));
vi.mock('../../api', () => ({ api }));

import { KnowledgeTab, type KnowledgeTabProps } from './KnowledgeTab';
import { KnowledgeMeter } from './KnowledgeMeter';
import { COPY, STARTERS } from './botKnowledgeCopy';

const jobName = (id: string | null) => (id === null ? 'All jobs' : id === JOB_A ? 'Inside Sales Associate' : 'Another job');

function renderTab(props: Partial<KnowledgeTabProps> = {}) {
  const handlers = { onAdd: vi.fn(), onEdit: vi.fn(), onHistory: vi.fn(), onChanged: vi.fn() };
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
      await screen.findByText('Too much knowledge for Christy, Inside Sales Associate: 41 of 40 items, 7,900 of 8,000 characters.'),
    ).toBeInTheDocument();
    expect(api.makeBotKnowledgeItemLive).toHaveBeenCalledWith(item.id, 2);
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
