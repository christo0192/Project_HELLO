/**
 * M047 slice M on the page: the proposal cards are checked in full and draw stored text as text (never
 * markup); the "@" menu works from the keyboard and names itself to a screen reader; the attention block
 * says "could not check" for an item the server could not read and one plain line when nothing is due.
 * Invented data only.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';
import { parseMineCard, MINE_COPY, type MyAgent } from '../../../../lib/hiku/mine';
import { MineCardView } from '../MineCards';
import { mentionQuery, useAgentMention } from '../AgentMention';
import { AttentionBlock } from '../AttentionBlock';

vi.mock('../../../../lib/hiku/mine', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../lib/hiku/mine')>();
  return { ...real, mineApi: { ...real.mineApi, attention: vi.fn(), saveMemory: vi.fn(async () => ({ memory: {} })) } };
});
import { mineApi } from '../../../../lib/hiku/mine';

const AREAS = { candidates: true, agents: true, calling: false, ashby: false, reports: false, actions: false };

function agent(name: string, id: string): MyAgent {
  return { id, name, icon: 'spark', colour: 'olive', description: '', instructions: 'x', inputs: [], answer_style: 'short', areas: AREAS, starter: '', version: 1, archived: false, last_used_at: null };
}

describe('the proposal cards', () => {
  it('refuses a card that is not exactly what it draws', () => {
    expect(parseMineCard({ type: 'memory_proposal', memory: { kind: 'secret', subject: 'general', text: 'x' } })).toBeNull();
    expect(parseMineCard({ type: 'memory_proposal', memory: { kind: 'note', subject: 'general', text: 'x'.repeat(401) } })).toBeNull();
    expect(parseMineCard({ type: 'agent_proposal', agent: { name: 'A', instructions: 'B', description: '', starter: '', icon: 'skull', colour: 'olive', answer_style: 'short', areas: AREAS } })).toBeNull();
    expect(parseMineCard({ type: 'confirm' })).toBeNull();
  });

  it('draws stored text as text, and saves only on the click', async () => {
    const card = parseMineCard({ type: 'memory_proposal', memory: { kind: 'note', subject: 'general', text: '<img src=x onerror=alert(1)> lead with the split' } })!;
    const { container } = render(<MineCardView card={card} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)> lead with the split')).toBeTruthy();
    expect(mineApi.saveMemory).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: MINE_COPY.proposalSave }));
    expect(mineApi.saveMemory).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(MINE_COPY.proposalSaved)).toBeTruthy();
  });
});

function MentionHarness({ onPick }: { onPick: (a: MyAgent) => void }) {
  const [value, setValue] = useState('');
  const mention = useAgentMention({ value, onChange: setValue, agents: [agent('Weekly brief', 'a1'), agent('Compare', 'a2')], onPick });
  return (
    <div className="relative">
      {mention?.popup}
      <textarea aria-label="Message" value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => mention?.onKeyDown(e)} {...mention?.inputProps} />
    </div>
  );
}

describe('the @ menu', () => {
  it('finds the word at the end', () => {
    expect(mentionQuery('hello @wee')).toBe('wee');
    expect(mentionQuery('mail a.b@c')).toBeNull();
  });

  it('arrows, Enter and Escape; a combobox with an active option', () => {
    const onPick = vi.fn();
    render(<MentionHarness onPick={onPick} />);
    const box = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(box, { target: { value: 'please @' } });
    expect(box.getAttribute('aria-controls')).toBeTruthy();
    expect(screen.getByRole('listbox', { name: MINE_COPY.mentionLabel })).toBeTruthy();
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    const active = box.getAttribute('aria-activedescendant')!;
    expect(document.getElementById(active)?.textContent).toContain('Compare');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'a2' }));
    expect((box as HTMLTextAreaElement).value).toBe('please ');
    fireEvent.change(box, { target: { value: '@w' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box.getAttribute('aria-controls')).toBeNull();
  });
});

describe('needs you today', () => {
  const wrap = (node: React.ReactNode) =>
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>{node}</MemoryRouter>
      </QueryClientProvider>,
    );

  it('says "could not check" instead of zero, with names as text', async () => {
    vi.mocked(mineApi.attention).mockResolvedValueOnce({
      checked_at: '2026-12-15T06:00:00.000Z',
      attention: {
        day: '2026-12-15',
        quiet: false,
        items: [
          { code: 'selects_unreviewed', state: 'ok', count: 7, names: ['Aarav Example', 'Bela Example'], more: true, reason: null, link: '/candidates' },
          { code: 'ashby_failed', state: 'unavailable', count: null, names: [], more: false, reason: null, link: null },
          { code: 'meet_today', state: 'ok', count: 0, names: [], more: false, reason: null, link: null },
        ],
      },
    });
    wrap(<AttentionBlock />);
    expect(await screen.findByText(MINE_COPY.attentionLabel.selects_unreviewed)).toBeTruthy();
    expect(screen.getByText(MINE_COPY.couldNotCheck)).toBeTruthy();
    expect(screen.queryByText(MINE_COPY.attentionLabel.meet_today)).toBeNull();
    expect(screen.getByText(/Aarav Example, Bela Example, and 5 more/)).toBeTruthy();
  });

  it('Selects to review: the ones with no Ashby decision on record are said apart, by name (calibration slice 1)', async () => {
    vi.mocked(mineApi.attention).mockResolvedValueOnce({
      checked_at: '2026-12-17T06:00:00.000Z',
      attention: {
        day: '2026-12-17',
        quiet: false,
        items: [
          { code: 'selects_unreviewed', state: 'ok', count: 2, names: ['Frankie Sample'], more: false, reason: null, link: '/candidates', ashby: { decision_known: true, pending: 1, unknown: 1, already_decided: 58, unknown_names: ['Noel Testcase'] } },
        ],
      },
    });
    wrap(<AttentionBlock />);
    expect(await screen.findByText('Selects to review')).toBeTruthy();
    expect(screen.getByText('Frankie Sample')).toBeTruthy();
    expect(screen.getByText(`${MINE_COPY.ashbyUnknown(1)}: Noel Testcase`)).toBeTruthy();
  });

  it('one plain line when nothing is due', async () => {
    vi.mocked(mineApi.attention).mockResolvedValueOnce({ checked_at: '2026-12-15T06:00:00.000Z', attention: { day: '2026-12-15', quiet: true, items: [] } });
    wrap(<AttentionBlock />);
    expect(await screen.findByText(MINE_COPY.attentionQuiet)).toBeTruthy();
  });
});
