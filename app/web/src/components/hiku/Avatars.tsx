/**
 * The two marks of the chat (F1-F3): Hiku's square in the accent fill, and an agent's ink circle
 * (Christy "C", Lexy "L"). Decorative: every message and card names its author in words.
 */
import { cx } from '../design/cx';

export function HikuAvatar({ size = 'md', className }: { size?: 'md' | 'lg'; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex shrink-0 select-none items-center justify-center rounded-control bg-info font-semibold text-surface',
        size === 'lg' ? 'h-12 w-12 text-xl' : 'h-7 w-7 text-label',
        className,
      )}
    >
      H
    </span>
  );
}

export function AgentAvatar({ letter = 'C' }: { letter?: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-8 w-8 shrink-0 select-none items-center justify-center rounded-full bg-ink text-label font-semibold text-surface"
    >
      {letter}
    </span>
  );
}
