/**
 * "Estimated length: 27 min of 30 min" with a bar against the bot's maximum length (design 1.1 item 4).
 * Over the limit is a warning in words, never a colour alone, and never blocks publishing.
 */
import { cx } from '../design';
import { estimateMinutes, estimateOverLimit } from '../../lib/lexy-bots-estimate';

export function LengthBar({ seconds, maxMinutes }: { seconds: number; maxMinutes: number }) {
  const minutes = estimateMinutes(seconds);
  const over = estimateOverLimit(seconds, maxMinutes);
  const share = Math.min(1, seconds / Math.max(1, maxMinutes * 60));
  return (
    <div className="flex flex-col gap-1.5" data-lexy-length="">
      <p className="text-label text-ink">
        {over
          ? `Estimated ${minutes} min, longer than the ${maxMinutes}-minute limit. Lexy will use fewer follow-ups and may not reach the last topics.`
          : `Estimated length: ${minutes} min of ${maxMinutes} min`}
      </p>
      <div aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-chip bg-[var(--rule)]">
        <div
          className={cx('h-full rounded-chip', over ? 'bg-warning' : 'bg-ink-secondary')}
          style={{ width: `${Math.round(share * 100)}%` }}
        />
      </div>
    </div>
  );
}
