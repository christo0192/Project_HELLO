/**
 * How Ashby Live Jobs names a job, shared by that page and the interview bot builder's job picker, so a
 * job reads the same everywhere (moved here unchanged from `pages/AshbyMissionControlPage.tsx`).
 */
import { api } from '../api';
import type { AshbyJob, AshbyJobsResponse } from '../types';
import { ADMIN_READS, adminKey } from './query/admin';
import type { AdminCache } from './query/admin';
import { fetchThroughCache } from './query/scope';

/**
 * How long the interview bot builder reuses the live Ashby job list for job names. The list is an
 * audited read (one audit row per read), and the app's rule for audited reads is no reuse: every open
 * reads afresh, exactly as Ashby Live Jobs does, so the audit trail records each time the list was seen.
 */
export const LIVE_JOB_NAMES_STALE_MS = 0;

/**
 * Display names for a list of jobs, unique WITHOUT an id — the ONE naming
 * rule, applied to the WHOLE job list (every status) so the picker, the rows
 * and the Delete confirmation all name a job identically.
 *
 * Ashby allows two jobs with one title — the same role hiring in two cities,
 * or a re-opened req — and two identical names leave an admin choosing (or
 * deleting) blind. So duplicates first gain the date each opened, which is
 * the difference a recruiter actually knows; any still identical (no date,
 * or opened the same day) are numbered ` (2)`, ` (3)` in list order. The id
 * would be unique too, but it is the one thing this page never shows.
 */
export function jobDisplayNames(jobs: AshbyJob[]): string[] {
  const titles = jobs.map((job) => job.title?.trim() || 'Untitled job');
  const perTitle = new Map<string, number>();
  for (const title of titles) perTitle.set(title, (perTitle.get(title) ?? 0) + 1);
  const dated = titles.map((title, i) => {
    if (perTitle.get(title) === 1) return title;
    const opened = openedDate(jobs[i].openedAt);
    return opened ? `${title} — opened ${opened}` : title;
  });
  const seen = new Map<string, number>();
  return dated.map((label) => {
    const n = (seen.get(label) ?? 0) + 1;
    seen.set(label, n);
    return n === 1 ? label : `${label} (${n})`;
  });
}

/**
 * The opening date as "2 Jul 2026", or null when Ashby's value is missing or
 * unparseable. FIXED locale and UTC, not the viewer's: this string becomes
 * part of a duplicate job's name, and that name is SAVED as the mapping's
 * label — a viewer-local format would store "2 Jul" for an admin in India and
 * render "Jul 1" for one in the US, and the row would then show two dates.
 *
 * Built by hand, not with `toLocaleDateString`: ICU versions disagree on the
 * short month (current ones print "Sept"), and a saved label must not depend
 * on which browser saved it.
 */
export const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function openedDate(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getUTCDate()} ${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/**
 * Every Ashby job's display name by job id, from the live job list Ashby Live Jobs reads
 * (`GET /api/integrations/ashby/mission-control/jobs`, admin only), through that page's own cache key.
 * Null when it could not be read: callers then fall back to the name saved with the job.
 */
export async function readLiveJobNames(admin: AdminCache): Promise<Map<string, string> | null> {
  try {
    const res = await fetchThroughCache<AshbyJobsResponse>(
      admin.cache,
      adminKey(admin, ADMIN_READS.ashbyLiveJobs, ''),
      () => api.listAshbyJobs(),
      { staleTime: LIVE_JOB_NAMES_STALE_MS },
    );
    const jobs = res.jobs ?? [];
    const names = jobDisplayNames(jobs);
    return new Map(jobs.map((job, i) => [job.id, names[i] as string]));
  } catch {
    return null;
  }
}

/**
 * The names a list of jobs shows: the live name when Ashby has it, else the saved label, else
 * "Untitled job"; any two that still read alike are numbered (2), (3) in list order, never told apart
 * by an id.
 */
export function namesForJobs(
  jobs: ReadonlyArray<{ external_job_id: string; job_label: string | null }>,
  live: ReadonlyMap<string, string> | null,
): Map<string, string> {
  const base = jobs.map((job) => live?.get(job.external_job_id) ?? (job.job_label?.trim() || 'Untitled job'));
  const seen = new Map<string, number>();
  return new Map(jobs.map((job, i) => {
    const label = base[i] as string;
    const n = (seen.get(label) ?? 0) + 1;
    seen.set(label, n);
    return [job.external_job_id, n === 1 ? label : `${label} (${n})`];
  }));
}
