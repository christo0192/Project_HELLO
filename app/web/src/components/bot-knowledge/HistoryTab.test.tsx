import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_A } from '../../test/botKnowledgeFixtures';
import type { KnowledgeRevision } from '../../lib/bot-knowledge-types';

const api = vi.hoisted(() => ({
  getBotKnowledgeHistory: vi.fn(),
  getBotKnowledgeItemHistory: vi.fn(),
  restoreBotKnowledgeItem: vi.fn(),
}));
vi.mock('../../api', () => ({ api }));

import { HistoryTab } from './HistoryTab';
import { COPY } from './botKnowledgeCopy';

const jobName = (id: string | null) => (id === JOB_A ? 'Inside Sales Associate' : 'All jobs');

function rev(over: Partial<KnowledgeRevision>): KnowledgeRevision {
  return {
    id: 'r0',
    item_id: 'item-1',
    item_version: 1,
    action: 'create',
    at: '2026-12-22T08:00:00.000Z',
    actor_name: 'Sample Admin',
    bot: 'christy',
    job_mapping_id: JOB_A,
    job_title: 'Inside Sales Associate',
    heading: 'the_call',
    question: null,
    body: 'The phone call takes 10 minutes.',
    status: 'draft',
    restored_from: null,
    previous: null,
    ...over,
  };
}

const newest = rev({ id: 'r2', item_version: 3, action: 'make_live', at: '2026-12-22T10:00:00.000Z', body: 'The phone call takes about 15 minutes.', status: 'live', previous: { question: null, body: 'The phone call takes about 15 minutes.' } });
const edit = rev({ id: 'r1', item_version: 2, action: 'edit', at: '2026-12-22T09:00:00.000Z', body: 'The phone call takes about 15 minutes.', previous: { question: null, body: 'The phone call takes 10 minutes.' } });
const created = rev({ id: 'r0' });

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.getBotKnowledgeHistory.mockResolvedValue({ items: [newest, edit, created], next_cursor: 'c1' });
});

describe('HistoryTab', () => {
  it('shows earlier and new text and restores as a draft after confirming', async () => {
    api.restoreBotKnowledgeItem.mockResolvedValue({ item: {} });
    const onChanged = vi.fn();
    render(<HistoryTab jobName={jobName} onChanged={onChanged} now={new Date('2026-12-22T12:00:00.000Z')} />);
    const row = await screen.findByRole('button', { name: /Sample Admin edited ‘The phone call’ \(Christy, Inside Sales Associate\)/ });
    expect(screen.getByRole('button', { name: /Sample Admin made live/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sample Admin added/ })).toBeInTheDocument();
    fireEvent.click(row);
    const panel = document.getElementById(row.getAttribute('aria-controls') ?? '') as HTMLElement;
    expect(panel).not.toHaveAttribute('hidden');
    // Removed words struck through, added words underlined, and the earlier text in full.
    expect(within(panel).getByText('10', { selector: 'del' })).toBeInTheDocument();
    expect(within(panel).getByText('about 15', { selector: 'ins' })).toBeInTheDocument();
    expect(within(panel).getByText('The phone call takes 10 minutes.')).toBeInTheDocument();

    // The newest change of the item offers no restore; an older one does.
    fireEvent.click(screen.getByRole('button', { name: /Sample Admin made live/ }));
    const newestPanel = document.getElementById(screen.getByRole('button', { name: /Sample Admin made live/ }).getAttribute('aria-controls') ?? '') as HTMLElement;
    expect(within(newestPanel).queryByRole('button', { name: COPY.restoreText })).toBeNull();

    fireEvent.click(within(panel).getByRole('button', { name: COPY.restoreText }));
    const dialog = screen.getByRole('dialog', { name: COPY.restoreTitle });
    expect(dialog).toHaveTextContent(COPY.restoreBody);
    expect(api.restoreBotKnowledgeItem).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: COPY.restoreConfirm }));
    // The item's version now is the newest change's version.
    await waitFor(() => expect(api.restoreBotKnowledgeItem).toHaveBeenCalledWith('item-1', 'r1', 3));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(COPY.restored));
  });

  it('loads more with the cursor', async () => {
    api.getBotKnowledgeHistory.mockResolvedValueOnce({ items: [newest], next_cursor: 'c1' }).mockResolvedValueOnce({ items: [edit], next_cursor: null });
    render(<HistoryTab jobName={jobName} onChanged={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: COPY.loadMore }));
    expect(await screen.findByRole('button', { name: /Sample Admin edited/ })).toBeInTheDocument();
    expect(api.getBotKnowledgeHistory).toHaveBeenLastCalledWith('c1', undefined);
    expect(screen.queryByRole('button', { name: COPY.loadMore })).toBeNull();
  });

  it('says so when there is no history', async () => {
    api.getBotKnowledgeHistory.mockResolvedValue({ items: [], next_cursor: null });
    render(<HistoryTab jobName={jobName} onChanged={() => undefined} />);
    expect(await screen.findByText(COPY.historyEmpty)).toBeInTheDocument();
  });
});
