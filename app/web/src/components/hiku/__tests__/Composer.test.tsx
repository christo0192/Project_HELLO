/**
 * The composer's rules (design 8.2, 8.3): Enter sends, Shift+Enter is a new line, nothing blank is sent,
 * a reason disables it, the JD chip is off ("Coming soon"), the kind chips toggle, the footer line exact.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Composer, COMPOSER_MAX_CHARS, type ComposerKind } from '../Composer';

function Harness({ onSend, disabledReason, note }: { onSend: (t: string) => void; disabledReason?: string; note?: string }) {
  const [value, setValue] = useState('');
  const [kind, setKind] = useState<ComposerKind>(null);
  return (
    <Composer
      value={value}
      onChange={setValue}
      onSend={(t) => {
        onSend(t);
        setValue('');
      }}
      placeholder="Reply to Hiku..."
      kind={kind}
      onKind={setKind}
      disabledReason={disabledReason}
      note={note}
    />
  );
}

describe('Composer', () => {
  it('Enter sends the trimmed text and keeps focus; Shift+Enter adds a line', async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    const box = screen.getByRole('textbox', { name: 'Message to Hiku' });
    await userEvent.type(box, 'first line{Shift>}{Enter}{/Shift}second  ');
    expect(box).toHaveValue('first line\nsecond  ');
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.type(box, '{Enter}');
    expect(onSend).toHaveBeenCalledWith('first line\nsecond');
    expect(box).toHaveValue('');
    expect(box).toHaveFocus();
  });

  it('a blank message is not sent, by Enter or by the button', async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    await userEvent.type(screen.getByRole('textbox'), '   {Enter}');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('the send button sends', async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    await userEvent.type(screen.getByRole('textbox'), 'hello');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledWith('hello');
  });

  it('a reason disables the box and is its description', () => {
    render(<Harness onSend={vi.fn()} disabledReason="Hiku is at its daily limit for everyone today." />);
    const box = screen.getByRole('textbox');
    expect(box).toBeDisabled();
    expect(box).toHaveAccessibleDescription('Hiku is at its daily limit for everyone today.');
  });

  it('the pending-card note describes the box, which stays usable', () => {
    render(<Harness onSend={vi.fn()} note="Sending a message puts this card aside" />);
    const box = screen.getByRole('textbox');
    expect(box).toBeEnabled();
    expect(box).toHaveAccessibleDescription('Sending a message puts this card aside');
  });

  it('attach a JD is shown but off; the kind chips toggle; the footer is exact', async () => {
    const { container } = render(<Harness onSend={vi.fn()} />);
    // No chat yet (no `attach`): off, and it says why.
    const attach = screen.getByRole('button', { name: /\+ Attach a JD/ });
    expect(attach).toHaveAttribute('aria-disabled', 'true');
    expect(attach).toHaveAccessibleDescription('Send your first message, then attach the job description.');
    const christy = screen.getByRole('button', { name: 'Christy · TA screening' });
    expect(christy).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(christy);
    expect(christy).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Lexy · AI screening' }));
    expect(christy).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Hiku drafts freely. Anything that goes live waits for your confirmation.')).toBeInTheDocument();
    await expect(container).toHaveNoViolations();
  });

  it('caps the text at 8,000 characters', () => {
    render(<Harness onSend={vi.fn()} />);
    expect(screen.getByRole('textbox')).toHaveAttribute('maxLength', String(COMPOSER_MAX_CHARS));
  });
});
