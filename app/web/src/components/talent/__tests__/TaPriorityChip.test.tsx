/**
 * The review priority chip (0244, M058): the existing StatusBadge in a signal-level tone (never a verdict
 * hue), the band in words, the hover, and nothing at all unless the candidate is TA pending with a band.
 */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TaPriorityChip } from '../TaPriorityChip';
import { TA_PRIORITY_HOVER } from '../candidateFilters';

describe('TaPriorityChip', () => {
  it.each([
    ['high', 'ink', true, 'High priority'],
    ['medium', 'ink-2', true, 'Medium priority'],
    ['low', 'neutral', false, 'Low priority'],
  ] as const)('%s: tone %s, dot %s, the words "%s" and the hover', (band, tone, dot, words) => {
    const { container } = render(<TaPriorityChip taDecision="pending" band={band} />);
    const chip = container.querySelector(`[data-ta-priority="${band}"]`);
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toBe(words);
    expect(chip!.getAttribute('title')).toBe(TA_PRIORITY_HOVER[band]);
    const badge = chip!.querySelector('[data-status-badge]');
    expect(badge!.getAttribute('data-status-badge')).toBe(tone);
    expect(badge!.querySelector('[aria-hidden="true"]') !== null).toBe(dot);
    // The word is the state: no sr-only prefix, nothing hidden from a screen reader but the dot.
    expect(chip!.querySelector('.sr-only')).toBeNull();
  });

  it('draws nothing when the candidate is not TA pending, has no band, or the band is unknown', () => {
    for (const [taDecision, band] of [
      ['accepted', 'high'],
      ['rejected', 'low'],
      [null, 'high'],
      [undefined, 'medium'],
      ['pending', null],
      ['pending', undefined],
      ['pending', 'urgent'],
    ] as const) {
      const { container } = render(<TaPriorityChip taDecision={taDecision} band={band} />);
      expect(container.innerHTML).toBe('');
    }
  });

  it('takes no verdict colour: only the signal-level tones', () => {
    const { container } = render(
      <>
        <TaPriorityChip taDecision="pending" band="high" />
        <TaPriorityChip taDecision="pending" band="medium" />
        <TaPriorityChip taDecision="pending" band="low" />
      </>,
    );
    const tones = [...container.querySelectorAll('[data-status-badge]')].map((b) => b.getAttribute('data-status-badge'));
    expect(tones).toEqual(['ink', 'ink-2', 'neutral']);
    expect(container.innerHTML).not.toMatch(/success|warning|danger|moving|closed|#[0-9a-f]{3,6}/i);
  });
});
