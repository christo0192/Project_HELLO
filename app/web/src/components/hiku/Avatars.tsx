/**
 * The two marks of the chat (F1-F3): Hiku's mark, and an agent's ink circle (Christy "C", Lexy "L").
 * Decorative: every message and card names its author in words.
 *
 * Hiku's mark (M047 "alive", R70) is a terracotta body with two eyes, drawn in CSS
 * (styles/hiku-alive.css): still beside a message, breathing and blinking in the working row, looking up
 * with its shell turning while it thinks. Under reduced motion it never moves.
 */
import '../../styles/hiku-alive.css';
import { cx } from '../design/cx';

/** The small mark's moods (the large character's are lib/hiku/character.ts `HikuMood`). */
export type HikuMarkMood = 'idle' | 'thinking' | 'found' | 'success' | 'worried';

export function HikuMark({
  size = 'md',
  mood = 'idle',
  animate = false,
  transitionName,
  live = false,
  className,
}: {
  size?: 'md' | 'lg';
  mood?: HikuMarkMood;
  animate?: boolean;
  /** Shared with the home view's character: sending from home, the character shrinks into this mark. */
  transitionName?: string;
  /** The one live mark beside Hiku's newest messages (tests find it by this). */
  live?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-hiku-mark=""
      data-size={size}
      data-mood={mood}
      data-animate={animate ? 'true' : 'false'}
      data-live={live ? '' : undefined}
      className={cx('hiku-mark', className)}
      style={transitionName ? { viewTransitionName: transitionName } : undefined}
    >
      <span className="hiku-mark__shell" />
      <span className="hiku-mark__face">
        <span className="hiku-mark__eye" />
        <span className="hiku-mark__eye" />
      </span>
    </span>
  );
}

export function HikuAvatar({ size = 'md', className }: { size?: 'md' | 'lg'; className?: string }) {
  return <HikuMark size={size} className={className} />;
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
