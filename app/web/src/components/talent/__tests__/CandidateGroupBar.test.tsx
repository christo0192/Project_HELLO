/**
 * The Candidates colour bar (owner, 2026-12-16): all eight entries always shown with name, count and
 * share, their numbers adding up to the printed total; each a toggle with aria-pressed, by mouse and
 * keyboard; Disconnected's reasons under it when chosen; no bar while the counts are unknown.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CandidateGroupBar } from '../CandidateGroupBar';
import { emptyGroupCounts, type GroupCounts } from '../candidateGroupView';

const NAMES = ['In process', 'Select', 'Borderline', 'Reject', 'No response', 'Disconnected', 'Advanced', 'Hired'];

function counts(): GroupCounts {
  const c = emptyGroupCounts();
  Object.assign(c, { in_process: 40, select: 12, borderline: 8, reject: 20, no_response: 9, disconnected: 10, advanced: 1, hired: 0 });
  return { counts: c, subs: new Map([['phone_failed', 6], ['archived_unscreened', 4]]), total: 100 };
}

const entries = () => screen.getAllByRole('button').filter((b) => b.hasAttribute('data-group-entry'));

describe('CandidateGroupBar', () => {
  it('shows all eight with numbers and shares that add up to the printed total; zero included', () => {
    const { container } = render(
      <CandidateGroupBar counts={counts()} selected={[]} onToggle={() => {}} selectedSubs={[]} onToggleSub={() => {}} />,
    );
    expect(entries().map((b) => b.getAttribute('data-group-entry'))).toEqual([
      'in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired',
    ]);
    for (const [i, name] of NAMES.entries()) expect(entries()[i]).toHaveTextContent(new RegExp(`^${name}`));
    const numbers = entries().map((b) => Number(within(b).getByText(/^\d+$/).textContent));
    expect(numbers.reduce((a, b) => a + b, 0)).toBe(100);
    expect(container.querySelector('[data-group-total]')).toHaveTextContent('Total 100');
    expect(container.querySelector('[data-group-share="in_process"]')).toHaveTextContent('40%');
    expect(container.querySelector('[data-group-count="hired"]')).toHaveTextContent('0');
    // Only non-empty groups draw a block; every entry is a button, the empty one too.
    expect(container.querySelectorAll('[data-group-segment]')).toHaveLength(7);
    expect(entries()).toHaveLength(8);
    for (const b of entries()) expect(b).toHaveAttribute('aria-pressed', 'false');
    // Not hover-only: nothing is hidden behind a title.
    expect(container.querySelector('[title]')).toBeNull();
  });

  it('a press, Enter and Space toggle; aria-pressed and a tick show the choice', async () => {
    const onToggle = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <CandidateGroupBar counts={counts()} selected={[]} onToggle={onToggle} selectedSubs={[]} onToggleSub={() => {}} />,
    );
    await user.click(screen.getByRole('button', { name: /^Reject/ }));
    expect(onToggle).toHaveBeenLastCalledWith('reject');
    screen.getByRole('button', { name: /^Select/ }).focus();
    await user.keyboard('{Enter}');
    expect(onToggle).toHaveBeenLastCalledWith('select');
    await user.keyboard(' ');
    expect(onToggle).toHaveBeenCalledTimes(3);
    rerender(<CandidateGroupBar counts={counts()} selected={['reject']} onToggle={onToggle} selectedSubs={[]} onToggleSub={() => {}} />);
    const reject = screen.getByRole('button', { name: /^Reject/ });
    expect(reject).toHaveAttribute('aria-pressed', 'true');
    expect(reject.querySelector('svg')).not.toBeNull();
    // A press on the block filters too.
    await user.click(document.querySelector('[data-group-segment="select"]')!);
    expect(onToggle).toHaveBeenLastCalledWith('select');
  });

  it("Disconnected chosen: its reasons, adding up to it, each a toggle", async () => {
    const onToggleSub = vi.fn();
    const user = userEvent.setup();
    render(
      <CandidateGroupBar counts={counts()} selected={['disconnected']} onToggle={() => {}} selectedSubs={['archived_unscreened']} onToggleSub={onToggleSub} />,
    );
    const reasons = screen.getByRole('group', { name: 'Disconnected, by reason' });
    const buttons = within(reasons).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Phone screen failed6', 'Archived before screening4']);
    expect(buttons[1]).toHaveAttribute('aria-pressed', 'true');
    await user.click(buttons[0]);
    expect(onToggleSub).toHaveBeenCalledWith('phone_failed');
  });

  it('counts unknown: no bar, no numbers, the entries still there', () => {
    const { container } = render(
      <CandidateGroupBar counts={null} selected={[]} onToggle={() => {}} selectedSubs={[]} onToggleSub={() => {}} />,
    );
    expect(container.querySelector('[data-group-track]')).toBeNull();
    expect(container.querySelector('[data-group-total]')).toBeNull();
    expect(entries()).toHaveLength(8);
    expect(container.querySelector('[data-group-count]')).toBeNull();
  });

  it('a capped search total reads N+', () => {
    const { container } = render(
      <CandidateGroupBar counts={counts()} capped selected={[]} onToggle={() => {}} selectedSubs={[]} onToggleSub={() => {}} />,
    );
    expect(container.querySelector('[data-group-total]')).toHaveTextContent('Total 100+');
  });
});
