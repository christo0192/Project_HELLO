/**
 * A `cand:<uuid>` reference in Hiku's prose, shown as a name chip (design 5.3, D9). The model never sees
 * names: the browser reads the name from the authorised candidate route with the user's own session, so
 * a person who may not read that candidate sees the neutral word instead. The chip is NOT a link:
 * navigation to a candidate comes only from server-built cards.
 */
import { useCandidateDetailQuery } from '../../lib/query/candidate-detail';
import { HIKU_COPY } from '../../lib/hiku/copy';

export function CandidateChip({ candidateId }: { candidateId: string }) {
  const read = useCandidateDetailQuery(candidateId);
  const name = read.data?.candidate?.name?.trim() || HIKU_COPY.candidateChip;
  return (
    <span
      data-candidate-chip=""
      className="mx-0.5 inline-flex items-center rounded-chip border border-line-strong bg-surface-secondary px-1.5 text-label font-medium text-ink"
    >
      {name}
    </span>
  );
}
