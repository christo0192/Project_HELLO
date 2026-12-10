/**
 * ReviewMarkControl (0171): one press marks reviewed, one press undoes, nothing else moves.
 */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { ReviewMarkControl } from '../ReviewMarkControl';
import type { ReviewMark } from '../../../types';

const ME = 'user-me-0000-0000-0000-000000000001';
const MARK: ReviewMark = { reviewed_at: '2026-12-10T09:02:00.000Z', reviewed_by: ME };
const THEIRS: ReviewMark = { reviewed_at: '2026-12-10T09:02:00.000Z', reviewed_by: '5f3a0000-0000-4000-8000-000000000002' };

function Harness({ start, onMark, onUndo, canMark = true }: {
  start: ReviewMark | null | undefined;
  onMark?: () => Promise<ReviewMark>;
  onUndo?: () => Promise<void>;
  canMark?: boolean;
}) {
  const [mark, setMark] = useState(start);
  return (
    <ReviewMarkControl
      mark={mark}
      canMark={canMark}
      reviewerId={ME}
      onMark={onMark ?? (async () => MARK)}
      onUndo={onUndo ?? (async () => undefined)}
      onChange={setMark}
    />
  );
}

describe('ReviewMarkControl', () => {
  it('renders nothing when the API did not answer marks', () => {
    const { container } = render(<Harness start={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('marks reviewed in one press, says who and when, and announces it', async () => {
    const onMark = vi.fn(async () => MARK);
    render(<Harness start={null} onMark={onMark} />);
    await userEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    expect(onMark).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/^Reviewed by you · /)).toBeInTheDocument();
    expect(screen.getByRole('status').textContent).toMatch(/^Marked reviewed\. Reviewed by you/);
    expect(screen.getByRole('button', { name: 'Undo review mark' })).toBeInTheDocument();
  });

  it('undoes in one press', async () => {
    const onUndo = vi.fn(async () => undefined);
    render(<Harness start={MARK} onUndo={onUndo} />);
    await userEvent.click(screen.getByRole('button', { name: 'Undo review mark' }));
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeInTheDocument();
    expect(screen.getByRole('status').textContent).toBe('Review mark removed. Not reviewed.');
  });

  it('keeps the state on a failure, offers Try again and says so', async () => {
    render(<Harness start={null} onMark={async () => { throw new Error('offline'); }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    expect(screen.getByRole('button', { name: 'Mark reviewed, try again' })).toHaveTextContent('Try again');
    expect(screen.getByRole('status').textContent).toBe('The review mark was not saved. Try again.');
  });

  it('sends one request however often it is pressed while one is on its way', async () => {
    let release: (mark: ReviewMark) => void = () => {};
    const onMark = vi.fn(() => new Promise<ReviewMark>((resolve) => { release = resolve; }));
    render(<Harness start={null} onMark={onMark} />);
    const button = screen.getByRole('button', { name: 'Mark reviewed' });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(onMark).toHaveBeenCalledTimes(1);
    await act(async () => release(MARK));
  });

  it('names someone else by a short id, and shows a read-only reader the mark with no button', () => {
    render(<Harness start={THEIRS} canMark={false} />);
    expect(screen.getByText(/^Reviewed by Reviewer 5f3a · /)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows a read-only reader "Not reviewed" in words', () => {
    render(<Harness start={null} canMark={false} />);
    expect(screen.getByText('Not reviewed')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('holds the room of its widest state in both states, so a press moves nothing beside it', () => {
    const { container, rerender } = render(<Harness start={null} />);
    const ghost = () => container.querySelector('[aria-hidden="true"].invisible');
    expect(ghost()?.textContent).toContain('Reviewed by Reviewer 0000');
    rerender(<Harness start={MARK} />);
    expect(ghost()?.textContent).toContain('Reviewed by Reviewer 0000');
  });
});

describe('ReviewMarkControl keeps keyboard focus', () => {
  it('moves focus to Undo after a mark, and back to Mark reviewed after an undo', async () => {
    render(<Harness start={null} />);
    screen.getByRole('button', { name: 'Mark reviewed' }).focus();
    await userEvent.keyboard('{Enter}');
    const undo = await screen.findByRole('button', { name: 'Undo review mark' });
    expect(undo).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Mark reviewed' })).toHaveFocus();
  });

  it('leaves focus on the pressed button when the change failed', async () => {
    render(<Harness start={null} onMark={async () => { throw new Error('offline'); }} />);
    screen.getByRole('button', { name: 'Mark reviewed' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Mark reviewed, try again' })).toHaveFocus();
  });
});
