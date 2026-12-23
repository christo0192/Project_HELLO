/**
 * The Review priority group in the Filters panel (0244, M058): inside the "TA screening (Christy)" sub-group,
 * directly below "TA pending", real labelled checkboxes with no number, one line saying what it is, and the
 * not-applied line when a tick in the address cannot be applied. No new row on the page: it lives in the panel.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CandidateFiltersButton, type FilterGroup } from '../CandidateFiltersPanel';
import {
  TA_ORDER,
  TA_PRIORITY_FILTER_HINT,
  TA_PRIORITY_OPTION_LABEL,
  TA_PRIORITY_ORDER,
  TA_PRIORITY_UNAVAILABLE_NOTE,
  taDecisionLabel,
  toggleTaDecisionChoice,
  toggleTaPriorityChoice,
} from '../candidateFilters';
import type { TaDecision, TaPriority } from '../../../types';

function Harness({
  priority = true,
  ta = true,
  unavailable = false,
  initialPriorities = [],
  onPriority = vi.fn(),
}: {
  priority?: boolean;
  ta?: boolean;
  unavailable?: boolean;
  initialPriorities?: TaPriority[];
  onPriority?: (key: string) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ taDecisions: TaDecision[]; taPriorities: TaPriority[] }>({
    taDecisions: initialPriorities.length > 0 ? ['pending'] : [],
    taPriorities: initialPriorities,
  });
  const taGroup: FilterGroup = {
    id: 'ta',
    label: 'TA screening (Christy)',
    options: TA_ORDER.map((t, i) => ({ key: t, label: taDecisionLabel(t)!, count: i + 1 })),
    selected: state.taDecisions,
    onToggle: (key) => setState((was) => toggleTaDecisionChoice(was, key as TaDecision)),
  };
  const priorityGroup: FilterGroup = {
    id: 'ta-priority',
    label: 'Review priority',
    options: TA_PRIORITY_ORDER.map((p) => ({ key: p, label: TA_PRIORITY_OPTION_LABEL[p], count: null })),
    selected: state.taPriorities,
    onToggle: (key) => {
      onPriority(key);
      setState((was) => toggleTaPriorityChoice(was, key as TaPriority));
    },
  };
  return (
    <div ref={rowRef} style={{ position: 'relative' }}>
      <CandidateFiltersButton
        rowRef={rowRef}
        activeCount={0}
        onClearAll={vi.fn()}
        status={{ group: { id: 'status', label: 'Status', options: [], selected: [], onToggle: vi.fn() }, subs: null }}
        recommendation={{ id: 'recommendation', label: 'AI recommendation', options: [], selected: [], onToggle: vi.fn() }}
        assessedTotal={3}
        ta={ta ? { group: taGroup, untracked: 2 } : null}
        taPriority={priority ? { group: priorityGroup, unavailable } : null}
        intake={null}
        resume={null}
      />
    </div>
  );
}

const open = () => fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));

describe('the Review priority group', () => {
  it('sits inside the TA sub-group, directly below TA pending, its options labelled checkboxes with no number', () => {
    render(<Harness />);
    open();
    const taBlock = document.querySelector('[data-ta-group]') as HTMLElement;
    const taFieldset = within(taBlock).getByRole('group', { name: 'TA screening (Christy)' });
    const group = within(taFieldset).getByRole('group', { name: 'Review priority' });
    const boxes = within(group).getAllByRole('checkbox');
    expect(boxes.map((b) => b.getAttribute('data-filter-option'))).toEqual(['high', 'medium', 'low']);
    expect(within(group).getByRole('checkbox', { name: 'High' })).not.toHaveAttribute('aria-describedby');
    expect(group.querySelector('[data-option-count]')).toBeNull();
    // Keyboard and reading order: TA pending, then High, Medium, Low, then the untracked line.
    const all = [...taBlock.querySelectorAll('input[type="checkbox"]')].map((b) => b.getAttribute('data-filter-option'));
    expect(all).toEqual(['accepted', 'rejected', 'pending', 'high', 'medium', 'low']);
    const hint = taBlock.querySelector('[data-ta-priority-hint]')!;
    expect(hint.textContent).toBe(TA_PRIORITY_FILTER_HINT);
    const untracked = taBlock.querySelector('[data-ta-untracked]')!;
    expect(hint.compareDocumentPosition(untracked) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(taBlock.querySelector('[data-ta-priority-unavailable]')).toBeNull();
  });

  it('is not drawn when the page passes none', () => {
    render(<Harness priority={false} />);
    open();
    expect(screen.queryByRole('group', { name: 'Review priority' })).toBeNull();
    expect(screen.queryByText(TA_PRIORITY_FILTER_HINT)).toBeNull();
  });

  it('ticking a priority ticks TA pending; unticking TA pending clears the priorities', () => {
    const onPriority = vi.fn();
    render(<Harness onPriority={onPriority} />);
    open();
    const group = screen.getByRole('group', { name: 'Review priority' });
    fireEvent.click(within(group).getByRole('checkbox', { name: 'High' }));
    expect(onPriority).toHaveBeenCalledWith('high');
    expect(within(group).getByRole('checkbox', { name: 'High' })).toBeChecked();
    const ta = screen.getByRole('group', { name: 'TA screening (Christy)' });
    expect(within(ta).getByRole('checkbox', { name: 'TA pending' })).toBeChecked();
    fireEvent.click(within(ta).getByRole('checkbox', { name: 'TA pending' }));
    expect(within(ta).getByRole('checkbox', { name: 'TA pending' })).not.toBeChecked();
    expect(within(group).getByRole('checkbox', { name: 'High' })).not.toBeChecked();
  });

  it('a tick that cannot be applied stays reachable, says so, and can be taken off, even with no TA group', () => {
    render(<Harness ta={false} unavailable initialPriorities={['low']} />);
    open();
    const group = screen.getByRole('group', { name: 'Review priority' });
    expect(within(group).getByRole('checkbox', { name: 'Low' })).toBeChecked();
    expect(screen.getByText(TA_PRIORITY_UNAVAILABLE_NOTE)).toBeInTheDocument();
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Low' }));
    expect(within(group).getByRole('checkbox', { name: 'Low' })).not.toBeChecked();
  });
});
