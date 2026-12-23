/**
 * IntakeDelayBanner: one quiet line on the Dashboard and Candidates pages, for staff, while the Ashby
 * import is really delayed (the sync is blocked, halted, not advancing or stale).
 *
 * WHY. Candidates uploaded straight into the Ashby screening stage are imported only by the Ashby sync
 * (the reconcile). When it stalls, nothing reaches the people who upload: no mail or chat alert exists,
 * and the Mission Control line is not watched. This line is on the two pages they do watch.
 *
 * NOT FOR "window large". A pass that re-reads a large window of Ashby changes still imports everything
 * it reads, so nothing is delayed: that early warning stays on Mission Control's Ashby sync line only
 * (`ashbySyncDelaysIntake`).
 *
 * WHO. Only an interviewer or an admin (the health read is interviewer and up). For anyone else (a
 * viewer, a shared viewer, a role not known yet) nothing is drawn and nothing is read. Mission Control
 * is an admin page: an admin gets a link to it, an interviewer is asked to tell an admin.
 *
 * READ. The same cache key as Mission Control's Ashby sync line (`ADMIN_READS.ashbyHealth`, which holds
 * exactly what `api.getAshbyHealth()` answers), fresh for five minutes: the health read is about ten
 * database reads, so a staff member moving between pages pays it at most once every five minutes. No
 * read on focus, on reconnect or on a timer (the client's defaults). A failed or refused read draws
 * nothing: the line only ever says what a payload says.
 *
 * SCREEN READERS. The visible line is not a live region, so it is not read out again on every page
 * visit. A separate, visually hidden polite live region speaks the words once per change: when this
 * tab first sees the delay, or sees it again after it had cleared.
 *
 * LOOK. Neutral tone, no motion. The words never name a code or a candidate.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { useAuthRole } from '../../lib/auth';
import { hasFullAccess } from '../../lib/roles';
import { ADMIN_READS, adminKey, useAdminCache } from '../../lib/query/admin';
import { useAppQuery } from '../../lib/query/scope';
import type { AshbyMcHealthResponse } from '../../types';
import { InlineNotice } from '../design';
import { ashbySyncDelaysIntake, ashbySyncState } from './ashbySync';

/** How long a held health answer counts as fresh for this line (five minutes). */
export const INTAKE_DELAY_FRESH_MS = 5 * 60_000;

export const INTAKE_DELAY_TEXT = 'Ashby import is delayed. Candidates added in Ashby may not appear yet.';
/** The ending for an admin, who can open Mission Control (the words are a link). */
export const INTAKE_DELAY_ADMIN_END = 'Details are in Mission Control.';
/** The ending for an interviewer, who cannot open Mission Control. */
export const INTAKE_DELAY_INTERVIEWER_END = 'Ask an admin to check Mission Control.';

/**
 * The words this tab last announced, or null when the delay has cleared since (or never showed).
 * Module state on purpose: it outlives a page change, so a new mount of the same line is silent.
 */
let announced: string | null = null;

/** Tests only: forget what this tab announced. */
export function resetIntakeDelayAnnouncement(): void {
  announced = null;
}

export interface IntakeDelayBannerProps {
  className?: string;
}

export function IntakeDelayBanner({ className }: IntakeDelayBannerProps) {
  const role = useAuthRole();
  const staff = hasFullAccess(role);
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
  const delayed = staff && Boolean(data) && ashbySyncDelaysIntake(ashbySyncState(data));
  const words = `${INTAKE_DELAY_TEXT} ${role === 'admin' ? INTAKE_DELAY_ADMIN_END : INTAKE_DELAY_INTERVIEWER_END}`;
  // What the live region says: empty when it mounts, filled after, and only for a change.
  const [spoken, setSpoken] = useState('');
  useEffect(() => {
    if (!staff || !data) return;
    if (!delayed) {
      announced = null;
      setSpoken('');
      return;
    }
    if (announced === words) return;
    announced = words;
    setSpoken(words);
  }, [staff, data, delayed, words]);

  if (!delayed) return null;
  return (
    <>
      <InlineNotice tone="neutral" role="none" className={className}>
        <span data-intake-delay="">
          {INTAKE_DELAY_TEXT}{' '}
          {/* Mission Control is an admin page: a link only for those who can open it. */}
          {role === 'admin' ? (
            <>
              Details are in{' '}
              <Link
                to="/mission-control"
                className="textlink rounded-sm font-medium text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
              >
                Mission Control
              </Link>
              .
            </>
          ) : (
            INTAKE_DELAY_INTERVIEWER_END
          )}
        </span>
      </InlineNotice>
      <span role="status" className="sr-only" data-intake-delay-live="">
        {spoken}
      </span>
    </>
  );
}
