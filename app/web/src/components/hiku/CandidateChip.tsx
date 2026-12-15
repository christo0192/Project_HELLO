/**
 * A `cand:<uuid>` reference in Hiku's prose, shown as a name chip (design 5.3) that links to the
 * candidate's page (`/candidates/:id`, the route in App.tsx), so it is reachable by keyboard like any
 * other link. Since ruling R68 Hiku itself may write names; it writes a reference for someone whose
 * name it does not have, and the browser reads the name from the authorised candidate route with the
 * user's own session, so a person who may not read that candidate sees the neutral word instead (and
 * the candidate page refuses them as it always does).
 *
 * `lookup: false` (past the first ten candidates of one message) shows the neutral word and reads nothing.
 * A name is kept 10 minutes, so reopening a chat does not read its chips again.
 */
import { Link } from 'react-router-dom';
import { useAppQuery, useQueryPrefix } from '../../lib/query/scope';
import { candidateQueryOptions } from '../../lib/query/candidate-detail';
import { HIKU_COPY } from '../../lib/hiku/copy';
import { cleanLine } from '../../lib/hiku/text';
import type { CandidateDetail } from '../../types';

export const CHIP_NAME_STALE_MS = 10 * 60_000;

export function CandidateChip({ candidateId, lookup = true }: { candidateId: string; lookup?: boolean }) {
  const prefix = useQueryPrefix();
  const read = useAppQuery<CandidateDetail | null>({
    ...candidateQueryOptions(prefix, candidateId),
    staleTime: CHIP_NAME_STALE_MS,
    enabled: lookup,
  });
  const name = (lookup && read.data?.candidate?.name ? cleanLine(read.data.candidate.name) : '') || HIKU_COPY.candidateChip;
  return (
    <Link
      to={`/candidates/${encodeURIComponent(candidateId)}`}
      data-candidate-chip=""
      className="mx-0.5 inline-flex items-center rounded-chip border border-line-strong bg-surface-secondary px-1.5 text-label font-medium text-ink underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-1 focus-visible:ring-offset-surface"
    >
      {name}
    </Link>
  );
}
