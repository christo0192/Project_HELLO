/**
 * The Candidates Filters button and panel (owner-approved picture "Filter A", 2026-12-10): one pop-up
 * that holds what the chip rows held. The pop-up contract is the app's (`useModal`): focus in on open,
 * back to the button on close, Escape, a Tab trap; and an outside press closes it.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CandidateFiltersButton, type FilterGroup } from '../CandidateFiltersPanel';

function group(id: string, label: string, keys: string[], selected: string[] = [], onToggle: (key: string) => void = vi.fn()): FilterGroup {
  return { id, label, options: keys.map((key, i) => ({ key, label: key[0]!.toUpperCase() + key.slice(1), count: i + 1, tone: 'moving' as const })), selected, onToggle };
}

function Harness({ activeCount = 0, onToggle = vi.fn(), onClearAll = vi.fn(), intake = true }: {
  activeCount?: number;
  onToggle?: (key: string) => void;
  onClearAll?: () => void;
  intake?: boolean;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const toggle = (key: string) => {
    onToggle(key);
    setSelected((was) => (was.includes(key) ? was.filter((k) => k !== key) : [...was, key]));
  };
  return (
    <div>
      <p>
        <button type="button">Outside</button>
      </p>
      <div ref={rowRef} style={{ position: 'relative' }}>
        <CandidateFiltersButton
          rowRef={rowRef}
          activeCount={activeCount}
          onClearAll={onClearAll}
          stage={[group('in_progress', 'In progress', ['new', 'queued'], selected, toggle), group('ready', 'Ready', ['screened'], selected, toggle)]}
          recommendation={group('recommendation', 'AI recommendation', ['advance', 'hold', 'reject'])}
          assessedTotal={6}
          intake={intake ? group('intake', 'Intake', ['resume_parsing']) : null}
          resume={null}
        />
      </div>
    </div>
  );
}

const button = () => screen.getByRole('button', { name: /^Filters/ });

describe('CandidateFiltersButton', () => {
  it('names its count: "Filters, 2 active", and plain "Filters" with none', () => {
    const { rerender } = render(<Harness activeCount={2} />);
    expect(button()).toHaveAccessibleName('Filters, 2 active');
    expect(document.querySelector('[data-filters-count]')?.textContent).toBe('2');
    rerender(<Harness activeCount={0} />);
    expect(button()).toHaveAccessibleName('Filters');
    expect(document.querySelector('[data-filters-count]')).toBeNull();
  });

  it('says it controls a closed pop-up, then an open one', () => {
    render(<Harness />);
    expect(button()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button());
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    expect(button()).toHaveAttribute('aria-expanded', 'true');
    expect(button()).toHaveAttribute('aria-controls', panel.id);
  });

  it('renders each group under its heading, with every option as a labelled checkbox and its count', () => {
    render(<Harness />);
    fireEvent.click(button());
    const stage = screen.getByRole('group', { name: 'Stage' });
    expect(within(stage).getByRole('group', { name: 'In progress' })).toBeInTheDocument();
    expect(within(stage).getByRole('group', { name: 'Ready' })).toBeInTheDocument();
    expect(within(stage).getByRole('checkbox', { name: 'New 1' })).not.toBeChecked();
    expect(within(stage).getByRole('checkbox', { name: 'Queued 2' })).toBeInTheDocument();
    const rec = screen.getByRole('group', { name: 'AI recommendation' });
    expect(within(rec).getAllByRole('checkbox')).toHaveLength(3);
    expect(within(rec).getByText('Of 6 with a recommendation.')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Intake' })).toBeInTheDocument();
  });

  it('applies a tick at once, with the panel still open', async () => {
    const onToggle = vi.fn();
    render(<Harness onToggle={onToggle} />);
    fireEvent.click(button());
    fireEvent.click(screen.getByRole('checkbox', { name: 'New 1' }));
    expect(onToggle).toHaveBeenCalledWith('new');
    expect(screen.getByRole('checkbox', { name: 'New 1' })).toBeChecked();
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
  });

  it('leaves out a group the data does not carry', () => {
    render(<Harness intake={false} />);
    fireEvent.click(button());
    expect(screen.queryByRole('group', { name: 'Intake' })).toBeNull();
  });

  it('Clear all clears; Done only closes and returns focus to the button', () => {
    const onClearAll = vi.fn();
    render(<Harness onClearAll={onClearAll} />);
    fireEvent.click(button());
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(onClearAll).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(button()).toHaveFocus();
  });

  it('from the keyboard: focus moves in on open, Escape closes and returns focus', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    button().focus();
    await user.keyboard('{Enter}');
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    expect(panel.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
    expect(button()).toHaveFocus();
  });

  it('keeps Tab inside the panel', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    fireEvent.click(button());
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    for (let i = 0; i < 12; i += 1) {
      await user.tab();
      expect(panel.contains(document.activeElement)).toBe(true);
    }
  });

  it('closes on an outside press', () => {
    render(<Harness />);
    fireEvent.click(button());
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull();
  });
});
