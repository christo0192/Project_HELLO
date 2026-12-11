/**
 * The Filters panel's Rubric group (0183, picture "Variant A, pick a job first"): directly under AI
 * recommendation; one quiet line with no job; with a job, the agent, "rating out of 4", one labelled group
 * per metric (name, weight) with four real checkboxes named "<metric>: <rating>", each with its count as
 * its description; a tick calls back with the metric and the level and shows at once.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CandidateFiltersButton, type FilterGroup, type RubricGroupProps } from '../CandidateFiltersPanel';

const group = (id: string, label: string): FilterGroup => ({
  id, label, options: [{ key: 'advance', label: 'Select', count: 3 }], selected: [], onToggle: vi.fn(),
});

function Harness({ rubric }: { rubric: RubricGroupProps | null }) {
  const rowRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={rowRef} style={{ position: 'relative' }}>
      <CandidateFiltersButton
        rowRef={rowRef}
        activeCount={0}
        onClearAll={vi.fn()}
        stage={[group('ready', 'Ready')]}
        recommendation={group('recommendation', 'AI recommendation')}
        assessedTotal={3}
        intake={null}
        resume={group('resume', 'Resume')}
        rubric={rubric}
      />
    </div>
  );
}

const open = () => {
  fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
  return screen.getByRole('dialog', { name: 'Filters' });
};

describe('the Rubric group', () => {
  it('is not drawn without rubric data', () => {
    render(<Harness rubric={null} />);
    expect(within(open()).queryByRole('group', { name: 'Rubric' })).toBeNull();
  });

  it('says to choose a job, with no ticks, when no job is chosen', () => {
    render(<Harness rubric={{ agent: null, metrics: [], scoredTotal: 0, onToggle: vi.fn() }} />);
    const rubric = within(open()).getByRole('group', { name: 'Rubric' });
    expect(rubric.textContent).toContain('Choose a job in the jobs list to filter by its rubric ratings.');
    expect(within(rubric).queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('sits directly under AI recommendation, before Resume', () => {
    render(<Harness rubric={{ agent: null, metrics: [], scoredTotal: 0, onToggle: vi.fn() }} />);
    const panel = open();
    const legends = Array.from(panel.querySelectorAll('fieldset > legend')).map((l) => l.textContent);
    expect(legends.indexOf('Rubric')).toBe(legends.indexOf('AI recommendation') + 1);
    expect(legends.indexOf('Resume')).toBeGreaterThan(legends.indexOf('Rubric'));
  });

  it('draws the agent\'s metrics as labelled groups of four named ticks, and calls back on a tick', () => {
    const onToggle = vi.fn();
    render(
      <Harness
        rubric={{
          agent: 'Asha · backend screens',
          scoredTotal: 12,
          onToggle,
          metrics: [
            { key: 'communication', name: 'Communication', weight: '50%', counts: [0, 1, 5, 5], selected: [4] },
            { key: 'stability', name: 'Stability', weight: '10%', counts: [2, 0, 1, 0], selected: [] },
          ],
        }}
      />,
    );
    const rubric = within(open()).getByRole('group', { name: 'Rubric' });
    expect(rubric.textContent).toContain('Asha · backend screens · rating out of 4');
    expect(rubric.textContent).toContain('Of 12 with a rubric on this job.');
    const communication = within(rubric).getByRole('group', { name: 'Communication' });
    expect(communication.textContent).toContain('50%');
    const boxes = within(communication).getAllByRole('checkbox');
    expect(boxes.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Communication: Poor', 'Communication: Average', 'Communication: Good', 'Communication: Excellent',
    ]);
    expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([false, false, false, true]);
    const good = within(communication).getByRole('checkbox', { name: 'Communication: Good' });
    expect(document.getElementById(good.getAttribute('aria-describedby')!)?.textContent).toBe('5 candidates');
    fireEvent.click(good);
    expect(onToggle).toHaveBeenCalledWith('communication', 3);
    // The tick shows at once, before the page's URL catches up.
    expect((good as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(rubric).getByRole('checkbox', { name: 'Stability: Poor' }));
    expect(onToggle).toHaveBeenLastCalledWith('stability', 1);
  });
});
