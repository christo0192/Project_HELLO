/**
 * useModal's `lockScroll: false`: a popover that sits in the page (the Candidates Filters panel) keeps
 * Escape, focus and the Tab trap but leaves the page scrollable. Locking it stranded the panel's lower
 * part below the window, and on a screen with classic scrollbars shifted the page sideways on every open.
 */
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useModal } from '../useModal';

function Panel({ open, lockScroll }: { open: boolean; lockScroll?: boolean }) {
  const ref = useModal({ open, onClose: () => {}, lockScroll });
  return open ? <div ref={ref} tabIndex={-1} role="dialog" aria-label={lockScroll === false ? 'popover' : 'modal'} /> : null;
}

afterEach(() => {
  document.body.style.overflow = '';
  vi.restoreAllMocks();
});

describe('useModal lockScroll', () => {
  it('leaves the page scrollable for a popover', () => {
    render(<Panel open lockScroll={false} />);
    expect(document.body.style.overflow).toBe('');
  });

  it('still locks by default', () => {
    const { unmount } = render(<Panel open />);
    expect(document.body.style.overflow).toBe('hidden');
    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('a popover closing never unlocks a modal still open, and a modal closing restores the page', () => {
    const { rerender } = render(
      <>
        <Panel open />
        <Panel open lockScroll={false} />
      </>,
    );
    expect(document.body.style.overflow).toBe('hidden');
    act(() =>
      rerender(
        <>
          <Panel open />
          <Panel open={false} lockScroll={false} />
        </>,
      ),
    );
    expect(document.body.style.overflow).toBe('hidden');
    act(() =>
      rerender(
        <>
          <Panel open={false} />
          <Panel open={false} lockScroll={false} />
        </>,
      ),
    );
    expect(document.body.style.overflow).toBe('');
  });

  it('focuses the panel without scrolling the page under it', () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    render(<Panel open lockScroll={false} />);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });
});
