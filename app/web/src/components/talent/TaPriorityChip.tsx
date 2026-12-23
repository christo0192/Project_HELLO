/**
 * The review priority of a TA-pending candidate in words (0244, M058): "High priority", "Medium priority" or
 * "Low priority", beside the existing "TA pending" text on the Candidates list.
 *
 * It orders manual review and is never a decision, so it takes no verdict hue: the existing StatusBadge's
 * signal-level tones only (ink, ink-2, neutral), and the word itself carries the state, never the colour. The
 * native `title` hover says what the tag is based on, as the page's other hovers do.
 *
 * Nothing is drawn unless the candidate's TA decision is pending and the row carries a band.
 */
import type { StatusTone } from '../design/StatusBadge';
import { StatusBadge } from '../design/StatusBadge';
import { cx } from '../design/cx';
import type { TaPriority } from '../../types';
import { isTaPriority, taPriorityLabel, TA_PRIORITY_HOVER } from './candidateFilters';

const TONE: Readonly<Record<TaPriority, StatusTone>> = { high: 'ink', medium: 'ink-2', low: 'neutral' };

export function TaPriorityChip({
  taDecision,
  band,
  className,
}: {
  taDecision: string | null | undefined;
  band: string | null | undefined;
  className?: string;
}) {
  if (taDecision !== 'pending' || !isTaPriority(band)) return null;
  return (
    <span data-ta-priority={band} title={TA_PRIORITY_HOVER[band]} className={cx('inline-flex align-middle', className)}>
      <StatusBadge tone={TONE[band]} dot={band !== 'low'}>
        {taPriorityLabel(band)}
      </StatusBadge>
    </span>
  );
}
