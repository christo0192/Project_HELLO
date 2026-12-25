/**
 * The Jobs tab (design 1.1 item 8): the jobs this bot is attached to, as TA screening or AI screening
 * jobs, Live / Paused / No live mapping. An admin and an interviewer add and remove
 * jobs (owner, 2026-12-23).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, EmptyPanel, ErrorPanel, InlineNotice, LoadingPanel, StatusBadge } from '../design';
import { lexyBotErrorCopy, lexyBotKeys, listLexyBotJobs } from '../../lib/lexy-bots';
import type { LexyBotJob, LexyBotStatus } from '../../lib/lexy-bots';
import { useAppQuery, useAppQueryClient, useQueryPrefix } from '../../lib/query/scope';
import { formatDate } from '../../lib/datetime';
import { AttachJobDialog, jobKindLabel } from './AttachJobDialog';
import { namesForJobs, readLiveJobNames } from '../../lib/ashby-job-names';
import { useAdminCache } from '../../lib/query/admin';
import { useAuthRole } from '../../lib/auth';
import { DetachJobDialog } from './DetachJobDialog';
import { TOUCH } from './TopicCard';

function removeButtonId(externalJobId: string): string {
  return `lexy-job-remove-${externalJobId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

function mappingWords(job: LexyBotJob): { label: string; tone: 'success' | 'neutral' | 'warning' } {
  if (job.mapping_status === 'enabled') return { label: 'Live', tone: 'success' };
  if (job.mapping_status === 'paused') return { label: 'Paused', tone: 'neutral' };
  if (job.mapping_status === 'drift') return { label: 'Needs a check', tone: 'warning' };
  return { label: 'No live mapping', tone: 'warning' };
}

export function BotJobsTab({ botId, botName, status, canChange, estimateSeconds = null }: {
  botId: string;
  botName: string;
  status: LexyBotStatus;
  canChange: boolean;
  /** The bot's estimated length, in seconds (what candidates get), for the attach result's lines. */
  estimateSeconds?: number | null;
}) {
  const prefix = useQueryPrefix();
  const cache = useAppQueryClient();
  const admin = useAdminCache();
  const isAdmin = useAuthRole() === 'admin';
  const query = useAppQuery(
    { queryKey: lexyBotKeys.jobs(prefix, botId), queryFn: ({ signal }) => listLexyBotJobs(botId, signal), staleTime: 0 },
    cache,
  );
  const [attachOpen, setAttachOpen] = useState(false);
  const [detaching, setDetaching] = useState<LexyBotJob | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const live = status === 'live';

  const finished = (message: string) => {
    // After a Remove, focus goes to the row that took its place (or the one before); to "Add a job" only
    // when no job is left.
    const removedIndex = detaching && jobs ? jobs.findIndex((j) => j.external_job_id === detaching.external_job_id) : -1;
    setAttachOpen(false);
    setDetaching(null);
    setDone(message);
    void cache.client.invalidateQueries({ queryKey: [...prefix, 'lexy-bots', 'list'], refetchType: 'none' });
    // The change is an event in the bot's history.
    void cache.client.invalidateQueries({ queryKey: lexyBotKeys.history(prefix, botId) });
    void query.refetch().then((result) => {
      if (removedIndex < 0) return;
      const left = result.data ?? [];
      const next = left[removedIndex] ?? left[removedIndex - 1];
      const target = next ? document.getElementById(removeButtonId(next.external_job_id)) : addRef.current;
      target?.focus();
    });
  };

  const jobs = query.data ?? null;
  // Ashby Live Jobs' names come from an admin's page: an admin reads them, everyone else sees the saved label.
  const [liveNames, setLiveNames] = useState<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    if (!isAdmin) return undefined;
    let gone = false;
    void readLiveJobNames(admin).then((names) => { if (!gone) setLiveNames(names); });
    return () => { gone = true; };
  }, [isAdmin, admin]);
  const names = useMemo(() => namesForJobs(jobs ?? [], liveNames), [jobs, liveNames]);
  const nameOf = (job: LexyBotJob) => names.get(job.external_job_id) ?? 'Untitled job';

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-section text-ink">Jobs that use this bot</h2>
          <p className="mt-1 max-w-[70ch] text-label text-ink-secondary">
            Candidates of these jobs get this interview. Every other job uses the mock call role-play.
          </p>
        </div>
        {canChange && (
          <Button
            ref={addRef}
            type="button"
            variant="primary"
            className={TOUCH}
            aria-haspopup="dialog"
            aria-disabled={!live}
            aria-describedby={!live ? 'lexy-jobs-not-live' : undefined}
            onClick={() => { if (live) setAttachOpen(true); }}
          >
            Add a job
          </Button>
        )}
      </div>
      {canChange && !live && (
        <p id="lexy-jobs-not-live" className="text-label text-ink-secondary">
          {status === 'archived' ? 'An archived bot cannot be attached to a job.' : 'Make the bot live before attaching it to a job.'}
        </p>
      )}
      {!canChange && <p className="text-label text-ink-secondary">Only an admin or an interviewer can change which jobs use this bot.</p>}

      <div role="status">{done && <InlineNotice tone="success" role="none">{done}</InlineNotice>}</div>

      {query.isPending && <LoadingPanel compact label="Loading jobs…" />}
      {query.error && (
        <ErrorPanel compact message={lexyBotErrorCopy(query.error, 'Jobs could not load.')} onRetry={() => void query.refetch()} />
      )}
      {jobs && jobs.length === 0 && (
        <EmptyPanel compact title="No jobs use this bot yet." hint={canChange ? 'Add a job with a live mapping to start using it.' : undefined} />
      )}
      {jobs && jobs.length > 0 && (
        <ul className="divide-y divide-[var(--rule)] border-y border-[var(--rule)]" aria-label="Jobs that use this bot">
          {jobs.map((job) => {
            const words = mappingWords(job);
            return (
              <li key={job.external_job_id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
                <div className="min-w-0">
                  <p className="break-words text-label font-medium text-ink">{nameOf(job)}</p>
                  <p className="text-meta text-ink-secondary">
                    {jobKindLabel(job.mapping_kind)}
                    {job.attached_at ? `, added ${formatDate(job.attached_at)}` : ''}
                  </p>
                </div>
                <StatusBadge tone={words.tone}>{words.label}</StatusBadge>
                {canChange && (
                  <div className="col-span-2 sm:col-span-1 sm:justify-self-end">
                    <Button
                      id={removeButtonId(job.external_job_id)}
                      type="button"
                      variant="danger-quiet"
                      size="sm"
                      className={TOUCH}
                      aria-haspopup="dialog"
                      aria-label={`Remove ${nameOf(job)}`}
                      onClick={() => setDetaching(job)}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <AttachJobDialog
        open={attachOpen}
        botId={botId}
        botName={botName}
        estimateSeconds={estimateSeconds}
        returnFocusRef={addRef}
        onClose={() => setAttachOpen(false)}
        onDone={finished}
      />
      {detaching && (
        <DetachJobDialog
          open
          botId={botId}
          botName={botName}
          externalJobId={detaching.external_job_id}
          jobName={nameOf(detaching)}
          returnFocusRef={addRef}
          onClose={() => setDetaching(null)}
          onDone={finished}
        />
      )}
    </div>
  );
}
