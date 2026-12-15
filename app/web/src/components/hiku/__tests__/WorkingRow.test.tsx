/**
 * The working row (R70) with fake timers: the words change every 2 to 3 seconds and never repeat in one
 * wait, the seconds come after about 12 s and "longer than usual" after about 30 s, reduced motion
 * changes slowly with nothing moving, a hidden tab sets no timer, and unmounting leaves none behind.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HIKU_COPY, HIKU_WORKING_WORDS } from '../../../lib/hiku/copy';
import { WORD_REDUCED_MS } from '../../../lib/hiku/working';
import { WorkingRow, WorkingStatus } from '../WorkingRow';

const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);
const text = (c: HTMLElement) => c.querySelector('[data-hiku-working-text]')?.textContent ?? '';
const note = (c: HTMLElement) => c.querySelector('[data-hiku-working-note]')?.textContent ?? null;

function setReducedMotion(on: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: on && query.includes('reduce'),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

const props = { startedAt: T0, status: null, plain: null, stopping: false, canStop: true };

describe('WorkingRow', () => {
  const realMatch = window.matchMedia;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    setReducedMotion(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    window.matchMedia = realMatch;
  });

  it('words change every 2 to 3 s with a soft swap, none twice in a wait; then the seconds and the slow line', () => {
    const { container } = render(<WorkingRow {...props} />);
    const seen: string[] = [text(container)];
    expect(seen[0]).toMatch(/…$/);
    expect(container.querySelector('[data-hiku-working-text]')).toHaveAttribute('data-shimmer', 'true');
    expect(container.querySelector('[data-hiku-mark]')).toHaveAttribute('data-animate', 'true');
    act(() => vi.advanceTimersByTime(1_999));
    expect(text(container)).toBe(seen[0]);
    for (let t = 0; t < 11_000; t += 100) {
      act(() => vi.advanceTimersByTime(100));
      const now = text(container);
      if (now !== seen[seen.length - 1]) seen.push(now);
    }
    // 13 s less a moment: four to six different words, all from the list, none repeated.
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(seen.length).toBeLessThanOrEqual(7);
    expect(new Set(seen).size).toBe(seen.length);
    for (const w of seen) expect(HIKU_WORKING_WORDS).toContain(w.replace(/…$/, ''));
    expect(note(container)).toBe('Still on it · 12 s');
    // One timer at a time, set again after each draw: time moves in steps, as a page's would.
    for (let i = 0; i < 18; i += 1) act(() => vi.advanceTimersByTime(1_000));
    expect(note(container)).toBe(HIKU_COPY.workingSlow(30, true));
  });

  it('a real label replaces the words, unanimated swap of the text only', () => {
    const { container, rerender } = render(<WorkingRow {...props} />);
    rerender(<WorkingRow {...props} status={{ kind: 'tool', label: 'Reading the agents' }} />);
    expect(text(container)).toBe('Reading the agents');
    act(() => vi.advanceTimersByTime(9_000));
    expect(text(container)).toBe('Reading the agents');
  });

  it('plain words stay plain; queued is still', () => {
    const { container, rerender } = render(<WorkingRow {...props} plain="confirm" />);
    expect(text(container)).toBe(HIKU_COPY.workingConfirm);
    act(() => vi.advanceTimersByTime(9_000));
    expect(text(container)).toBe(HIKU_COPY.workingConfirm);
    rerender(<WorkingRow {...props} status={{ kind: 'queued', position: 2, text: "You're 2nd in line" }} />);
    expect(text(container)).toBe("You're 2nd in line");
    expect(container.querySelector('[data-hiku-mark]')).toHaveAttribute('data-animate', 'false');
    expect(container.querySelector('[data-hiku-working-text]')).toHaveAttribute('data-shimmer', 'false');
  });

  it('reduced motion: nothing moves and the words change only every 8 s', () => {
    setReducedMotion(true);
    const { container } = render(<WorkingRow {...props} />);
    expect(container.querySelector('[data-hiku-mark]')).toHaveAttribute('data-animate', 'false');
    expect(container.querySelector('[data-hiku-working-text]')).toHaveAttribute('data-animate', 'false');
    const first = text(container);
    act(() => vi.advanceTimersByTime(WORD_REDUCED_MS - 100));
    expect(text(container)).toBe(first);
    act(() => vi.advanceTimersByTime(200));
    expect(text(container)).not.toBe(first);
  });

  it('a hidden tab sets no timer; coming back catches up; unmount leaves no timer', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const { container, unmount } = render(<WorkingRow {...props} />);
    const first = text(container);
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(20_000));
    expect(text(container)).toBe(first);
    hidden.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(text(container)).not.toBe(first);
    expect(note(container)).toBe('Still on it · 20 s');
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockRestore();
  });

  it('hidden from screen readers; the status region says "Hiku is working" once, and once more after 30 s', () => {
    const { container } = render(
      <>
        <WorkingRow {...props} />
        <WorkingStatus wait={props} />
      </>,
    );
    expect(container.querySelector('[data-hiku-working]')).toHaveAttribute('aria-hidden', 'true');
    const status = container.querySelector('[data-hiku-working-status]');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent(HIKU_COPY.working);
    act(() => vi.advanceTimersByTime(29_000));
    expect(status).toHaveTextContent(new RegExp(`^${HIKU_COPY.working}$`));
    act(() => vi.advanceTimersByTime(1_500));
    expect(status).toHaveTextContent(HIKU_COPY.workingSlowSpoken(true));
  });
});
