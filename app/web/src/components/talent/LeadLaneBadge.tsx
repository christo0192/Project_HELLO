/**
 * The lead type of a candidate in words (0218): "Warm" (Hello Christy) or "Cold" (New Lead), a neutral badge
 * so the word carries the meaning, never a colour. Nothing for a candidate with no lane (or an API without it).
 */
import { StatusBadge } from '../design/StatusBadge';
import { leadLaneShort } from './candidateFilters';

export function LeadLaneBadge({ lane, className }: { lane: string | null | undefined; className?: string }) {
  const word = leadLaneShort(lane);
  if (!word) return null;
  return (
    <span data-lead-lane={lane} className={className}>
      <StatusBadge tone="neutral" dot={false}>
        {word}
        <span className="sr-only"> lead</span>
      </StatusBadge>
    </span>
  );
}
