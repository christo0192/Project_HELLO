/**
 * "Add a job" (design 1.1 item 8): pick a job that has a live mapping in Ashby Live Jobs; each job shows
 * the interview it uses now. A job that uses another bot asks before switching. Attaching also ties
 * every booked, not started interview of the job to this bot.
 *
 * Length never blocks attaching. When the API answers with warnings (the estimate is longer than the
 * public booking slot, or over the 60-minute safety stop; for a bot over 30 minutes, interviews booked
 * before keep the 45-minute Google Meet call limit), the dialog stays open on the result: one plain line
 * each, and Done. The picker's instructions go once the result shows.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Button, Combobox, Dialog, InlineNotice } from '../design';
import type { ComboboxOption } from '../design';
import { attachLexyBotJob, attachWarningLines, lexyBotErrorCopy, listLexyJobOptions } from '../../lib/lexy-bots';
import type { LexyJobOption } from '../../lib/lexy-bots';
import { namesForJobs, readLiveJobNames } from '../../lib/ashby-job-names';
import { useAdminCache } from '../../lib/query/admin';
import { useAuthRole } from '../../lib/auth';
import { TOUCH } from './TopicCard';

export function jobKindLabel(kind: LexyJobOption['mapping_kind']): string {
  return kind === 'screening' ? 'TA screening job' : kind === 'r1_interview' ? 'AI screening job' : 'Job';
}

/** A job's state on Ashby Live Jobs, in words, and whether the bot runs there now. */
export function jobStateWords(status: LexyJobOption['mapping_status']): { label: string; runs: boolean } {
  if (status === 'enabled') return { label: 'Live', runs: true };
  if (status === 'paused') return { label: 'Paused', runs: false };
  if (status === 'drift') return { label: 'Needs a check', runs: false };
  return { label: 'No live mapping', runs: false };
}

export interface AttachOutcome {
  message: string;
  lines: string[];
}

/**
 * Where an attach that carried warnings says so: the result and its warnings, one per line. It is in the
 * dialog from the start and empty until then, so a screen reader reads the text when it appears (a status
 * region mounted together with its text is often not read).
 */
export function AttachResultStatus({ result }: { result: AttachOutcome | null }) {
  return (
    <div role="status" className={result ? 'flex flex-col gap-3' : undefined}>
      {result && (
        <>
          <InlineNotice tone="success" role="none">{result.message}</InlineNotice>
          <InlineNotice tone="warning" role="none">
            <ul className="flex flex-col gap-1" aria-label="Things to know">
              {result.lines.map((line) => <li key={line}>{line}</li>)}
            </ul>
          </InlineNotice>
        </>
      )}
    </div>
  );
}

/** Done, under the result; it takes focus when it appears. */
export function AttachResultDone({ onDone }: { onDone: () => void }) {
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => done.current?.focus(), []);
  return (
    <div className="mt-4 flex flex-wrap justify-end gap-2">
      <Button ref={done} type="button" variant="primary" className={TOUCH} onClick={onDone}>
        Done
      </Button>
    </div>
  );
}

export interface AttachJobDialogProps {
  open: boolean;
  botId: string;
  botName: string;
  /** The bot's estimated length, in seconds (what candidates get), or null when not known. */
  estimateSeconds?: number | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onDone: (message: string) => void;
}

export function AttachJobDialog({ open, botId, botName, estimateSeconds = null, returnFocusRef, onClose, onDone }: AttachJobDialogProps) {
  const [jobs, setJobs] = useState<LexyJobOption[] | null>(null);
  const [liveNames, setLiveNames] = useState<ReadonlyMap<string, string> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** An attach that went through with warnings: shown here until Done. */
  const [result, setResult] = useState<AttachOutcome | null>(null);
  const admin = useAdminCache();
  const isAdmin = useAuthRole() === 'admin';

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    setJobs(null);
    setLoadError(null);
    setChoice('');
    setConfirming(false);
    setError(null);
    setResult(null);
    listLexyJobOptions(controller.signal)
      .then(setJobs)
      .catch((e) => { if (!controller.signal.aborted) setLoadError(lexyBotErrorCopy(e, 'Jobs could not load.')); });
    // The names Ashby Live Jobs shows (live, and dated when two share a title), for an admin, whose page that is;
    // the saved label otherwise.
    if (isAdmin) void readLiveJobNames(admin).then((names) => { if (!controller.signal.aborted) setLiveNames(names); });
    return () => controller.abort();
  }, [open, attempt, admin, isAdmin]);

  const names = useMemo(() => namesForJobs(jobs ?? [], liveNames), [jobs, liveNames]);
  const options = useMemo<ComboboxOption[]>(
    () => (jobs ?? []).map((job) => {
      const state = jobStateWords(job.mapping_status);
      return {
        value: job.external_job_id,
        label: names.get(job.external_job_id) ?? 'Untitled job',
        description: [
          `${jobKindLabel(job.mapping_kind)}, ${state.label.toLowerCase()}`,
          state.runs ? null : 'the bot will not run there until the job is live',
          `interview now: ${job.bot ? job.bot.name || 'another bot' : 'Mock call role-play'}`,
        ].filter(Boolean).join('. '),
        disabled: job.bot?.id === botId,
        tag: job.bot?.id === botId ? 'This bot' : state.label,
        group: state.runs ? 'Live jobs' : 'Not live: the bot will not run there yet',
      };
    }),
    [jobs, botId, names],
  );
  const chosen = jobs?.find((job) => job.external_job_id === choice) ?? null;
  const replacing = chosen?.bot && chosen.bot.id !== botId ? chosen.bot : null;
  const jobName = chosen ? (names.get(chosen.external_job_id) ?? 'This job') : 'This job';

  async function attach() {
    if (!chosen || busy) return;
    if (replacing && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const answer = await attachLexyBotJob(botId, chosen.external_job_id, replacing !== null);
      const message = answer.unchanged
        ? `${jobName} already uses ${botName}.`
        : `${jobName} now uses ${botName}.${answer.tied > 0 ? ` ${answer.tied} booked ${answer.tied === 1 ? 'interview' : 'interviews'} will use it too.` : ''}`;
      const lines = attachWarningLines(answer.warnings, estimateSeconds);
      if (lines.length === 0) onDone(message);
      else setResult({ message, lines });
    } catch (e) {
      setError(lexyBotErrorCopy(e, 'The job was not added.'));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      // Closed on the result: the job was added, so the tab is told as by Done.
      onClose={() => (result ? onDone(result.message) : onClose())}
      idPrefix="lexy-attach-job"
      title={`Add a job to ${botName}`}
      description={result ? undefined : 'Jobs in Ashby Live Jobs are listed, live or paused; the bot runs only while a job is live. Interviews for the job that have not started yet will use this bot.'}
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      <AttachResultStatus result={result} />
      {result ? (
        <AttachResultDone onDone={() => onDone(result.message)} />
      ) : (
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void attach(); }}>
        <div className="flex flex-col gap-1.5">
          <label id="lexy-attach-job-label" htmlFor="lexy-attach-job-picker" className="form-label">
            Job
          </label>
          <Combobox
            id="lexy-attach-job-picker"
            labelId="lexy-attach-job-label"
            value={choice}
            onChange={(value) => { setChoice(value); setConfirming(false); setError(null); }}
            options={options}
            placeholder={jobs === null && !loadError ? 'Loading jobs…' : 'Choose a job'}
            searchLabel="Search jobs"
            listLabel="Jobs with a live mapping"
            noun={['job', 'jobs']}
            loading={jobs === null && !loadError}
            disabled={busy || jobs === null}
            size="lg"
          />
          {jobs !== null && jobs.length === 0 && (
            <p className="text-label text-ink-secondary">No job has a live mapping right now. Add one in Ashby Live Jobs first.</p>
          )}
          {loadError && (
            <p className="text-label text-ink-secondary">
              {loadError}{' '}
              <button type="button" className="textlink" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
            </p>
          )}
        </div>
        {confirming && replacing && (
          <InlineNotice tone="warning" role="alert">
            {`This job uses '${replacing.name}'. Switch it to '${botName}'? Interviews for this job that have not started yet will use '${botName}'.`}
          </InlineNotice>
        )}
        {error && <InlineNotice tone="danger" role="alert">{error}</InlineNotice>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" className={TOUCH} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" className={TOUCH} loading={busy} disabled={!chosen}>
            {confirming && replacing ? 'Switch it' : 'Add job'}
          </Button>
        </div>
      </form>
      )}
    </Dialog>
  );
}
