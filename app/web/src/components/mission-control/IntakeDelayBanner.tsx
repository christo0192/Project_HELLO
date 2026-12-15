/**
 * IntakeDelayBanner: one quiet line on the Dashboard and Candidates pages, for staff, while the Ashby
 * sync needs attention (blocked, halted, not advancing, stale, or re-reading a large window).
 *
 * WHY. Candidates uploaded straight into the Ashby screening stage are imported only by the Ashby sync
 * (the reconcile). When it stalls, nothing reaches the people who upload: no mail or chat alert exists,
 * and the Mission Control line is not watched. This line is on the two pages they do watch.
 *
 * WHO. Only an interviewer or an admin (the health read is interviewer and up). For anyone else (a
 * viewer, a shared viewer, a role not known yet) nothing is drawn and nothing is read.
 *
 * READ. The same cache key as Mission Control's Ashby sync line (`ADMIN_READS.ashbyHealth`, which holds
 * exactly what `api.getAshbyHealth()` answers), fresh for one minute. No read on focus, on reconnect or
 * on a timer (the client's defaults). A failed or refused read draws nothing: the line only ever says
 * what a payload says.
 *
 * LOOK. Neutral tone, `role="status"`, no motion. The words never name a code or a candidate.
 */
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { useAuthRole } from '../../lib/auth';
import { ADMIN_READS, adminKey, useAdminCache } from '../../lib/query/admin';
import { useAppQuery } from '../../lib/query/scope';
import type { AshbyMcHealthResponse } from '../../types';
import { InlineNotice } from '../design';
import { ashbySyncNeedsAttention, ashbySyncState } from './ashbySync';

/** How long a held health answer counts as fresh for this line (one minute). */
export const INTAKE_DELAY_FRESH_MS = 60_000;

export const INTAKE_DELAY_TEXT = 'Ashby import is delayed. Candidates added in Ashby may not appear yet.';

export interface IntakeDelayBannerProps {
  className?: string;
}

export function IntakeDelayBanner({ className }: IntakeDelayBannerProps) {
  const role = useAuthRole();
  const staff = role === 'admin' || role === 'interviewer';
  const admin = useAdminCache();
  const { data } = useAppQuery<AshbyMcHealthResponse>(
    {
      queryKey: adminKey(admin, ADMIN_READS.ashbyHealth),
      queryFn: () => api.getAshbyHealth(),
      enabled: staff,
      staleTime: INTAKE_DELAY_FRESH_MS,
    },
    admin.cache,
  );
  if (!staff || !data) return null;
  if (!ashbySyncNeedsAttention(ashbySyncState(data))) return null;
  return (
    <InlineNotice tone="neutral" role="status" className={className}>
      <span data-intake-delay="">
        {INTAKE_DELAY_TEXT} Details are in{' '}
        {/* Mission Control is an admin page: a link only for those who can open it. */}
        {role === 'admin' ? (
          <Link
            to="/mission-control"
            className="textlink rounded-sm font-medium text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
          >
            Mission Control
          </Link>
        ) : (
          'Mission Control'
        )}
        .
      </span>
    </InlineNotice>
  );
}
