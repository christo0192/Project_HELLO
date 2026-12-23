/**
 * The "AI Screening" side of Ashby Live Jobs (0152).
 *
 * An AI Screening mapping lets candidates with an application on an Ashby job book the R1
 * interview with Lexy on the public booking page. It has NO agent (role) and NO stages, is live
 * as soon as it is added, and never starts phone screening: the API and the database keep it out
 * of the whole screening flow. Rows: the job, a Live/Paused pill, Pause/Resume, and More -> Delete
 * (only when paused, as on the screening list). No role line, no stage warnings, no form, binding
 * or backlog actions.
 *
 * A job live in TA Screening is open for Lexy bookings too (the booking page accepts any live
 * mapping of the job), so it is LISTED here as live, managed from TA Screening. It needs no second
 * mapping: one live mapping per job is a database rule, and the add dialog says why it is disabled.
 *
 * Structured Lexy bots (only with `lexyBots`, from GET /api/me's `lexy_bots`): each row says which
 * interview the job uses ("Interview: {name}", the mock call role-play when no bot is attached) with
 * "Change", and the add dialog has an "Interview" select; the bot is attached once the mapping exists.
 * Without the flag nothing here changes and no bot read is made.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import type { AshbyJob, AshbyMcMapping } from '../../types';
import { Button, Combobox, cx, Dialog, EmptyPanel, GlassPanel, InlineNotice, SectionHeader, StatusBadge } from '../design';
import type { ComboboxOption } from '../design';
import { OverflowMenu } from '../design/OverflowMenu';
import type { OverflowMenuItem } from '../design/OverflowMenu';
import { attachLexyBotJob, listLexyBots, listLexyJobOptions } from '../../lib/lexy-bots';
import type { LexyBotSummary } from '../../lib/lexy-bots';
import { ChangeJobInterviewDialog, MOCK_CALL_LABEL, interviewOptions } from '../lexy-bots/ChangeJobInterviewDialog';

const TOUCH = '[@media(pointer:coarse)]:min-h-11';

/** Plain-English copy for the closed codes the interview routes answer. */
export function interviewMappingErrorCopy(err: unknown): string {
  const code = err instanceof ApiError ? err.message : '';
  switch (code) {
    case 'already_mapped': return 'This job is already live in one of the two lists. Refresh to see it.';
    case 'job_not_open': return 'This job is not open in Ashby any more, so it cannot be used for AI screening.';
    case 'job_unknown': return 'Ashby did not list this job (it may be confidential or deleted).';
    case 'probe_unavailable': return 'Ashby could not be reached. Try again in a moment.';
    case 'integration_disabled': return 'The Ashby integration is switched off.';
    case 'invalid_label': return 'The job name is too long to save.';
    case 'mapping_enabled': return 'Pause the job first, then delete it.';
    case 'archived': return 'This job was already deleted. Refresh the list.';
    case 'not_found': return 'This job is no longer in the list. Refresh the list.';
    default: return 'That did not work. Try again in a moment.';
  }
}

type MappedAs = 'shared' | 'screening' | 'r1_interview' | 'listed';
/** Why a job cannot be picked. */
const MAPPED_GROUP: Record<MappedAs, string> = {
  shared: 'Already live for Lexy, through TA Screening',
  screening: 'In TA Screening, not live there',
  listed: 'Already in one of the two lists',
  r1_interview: 'Already in AI Screening',
};

export interface AshbyInterviewMappingsProps {
  /** Every live mapping of both kinds (the "already in" reason needs both). */
  mappings: readonly AshbyMcMapping[];
  /** Job ids mapped past the list's cut (screening kind unless the list says otherwise). */
  mappedJobIds: readonly string[];
  loaded: boolean;
  jobs: readonly AshbyJob[] | null;
  jobsStatus: 'loading' | 'ready' | 'error';
  jobNames: ReadonlyMap<string, { name: string }> | null | undefined;
  onReloadJobs: () => void;
  /** Reload the mapping list after a change. */
  onChanged: () => Promise<void> | void;
  /** Structured Lexy bots are on for this person (GET /api/me `lexy_bots`). Off: exactly as before. */
  lexyBots?: boolean;
  /** Admins may change a job's interview (design 7.3); everyone else reads it. */
  canChangeInterview?: boolean;
}

export function AshbyInterviewMappings({
  mappings, mappedJobIds, loaded, jobs, jobsStatus, jobNames, onReloadJobs, onChanged, lexyBots = false, canChangeInterview = false,
}: AshbyInterviewMappingsProps) {
  const rows = useMemo(() => mappings.filter((m) => m.kind === 'r1_interview'), [mappings]);
  /** Live in TA Screening, so open for Lexy too. */
  const shared = useMemo(() => mappings.filter((m) => m.kind !== 'r1_interview' && m.status === 'enabled'), [mappings]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [jobKey, setJobKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null);
  const [deleting, setDeleting] = useState<AshbyMcMapping | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const addTrigger = useRef<HTMLButtonElement>(null);

  // ── Structured Lexy bots: which interview each job uses (only with the flag) ──
  const [interviewOf, setInterviewOf] = useState<ReadonlyMap<string, { id: string; name: string } | null> | null>(null);
  const [liveBots, setLiveBots] = useState<LexyBotSummary[]>([]);
  const [interviewRead, setInterviewRead] = useState<'loading' | 'ready' | 'error'>('loading');
  const [botChoice, setBotChoice] = useState('');
  /** The design's sentence when the mapping was made but the bot could not be attached. */
  const [attachWarning, setAttachWarning] = useState<string | null>(null);
  const [changing, setChanging] = useState<{ externalJobId: string; name: string } | null>(null);
  const changeTrigger = useRef<HTMLButtonElement | null>(null);
  const readInterviews = useCallback(async () => {
    if (!lexyBots) return;
    try {
      const [options, list] = await Promise.all([listLexyJobOptions(), listLexyBots(false)]);
      setInterviewOf(new Map(options.map((option) => [option.external_job_id, option.bot])));
      setLiveBots(list.bots.filter((bot) => bot.status === 'live'));
      setInterviewRead('ready');
    } catch {
      setInterviewRead('error');
    }
  }, [lexyBots]);
  useEffect(() => { void readInterviews(); }, [readInterviews]);
  const interviewLine = (externalJobId: string, name: string) => {
    if (!lexyBots) return null;
    const bot = interviewOf?.get(externalJobId) ?? null;
    return (
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
        <p className="text-label text-ink-secondary">
          {interviewRead === 'error'
            ? 'Interview: could not be read'
            : interviewRead === 'loading'
              ? 'Interview: loading…'
              : `Interview: ${bot ? bot.name : MOCK_CALL_LABEL}`}
        </p>
        {interviewRead === 'ready' && canChangeInterview && (
          <button
            type="button"
            className={cx('textlink text-label', TOUCH)}
            aria-haspopup="dialog"
            aria-label={`Change the interview for ${name}`}
            onClick={(e) => {
              changeTrigger.current = e.currentTarget;
              setChanging({ externalJobId, name });
            }}
          >
            Change
          </button>
        )}
      </div>
    );
  };

  const nameOf = (m: AshbyMcMapping) => jobNames?.get(m.externalJobId)?.name ?? m.label ?? 'Ashby job';

  /** Open jobs; a job live in either list stays listed, disabled, with the reason. */
  const options = useMemo(() => {
    const kindOf = new Map<string, MappedAs>();
    for (const id of mappedJobIds) kindOf.set(id, 'listed');
    for (const m of mappings) {
      kindOf.set(m.externalJobId, m.kind === 'r1_interview' ? 'r1_interview' : m.status === 'enabled' ? 'shared' : 'screening');
    }
    return (jobs ?? []).filter((j) => j.status === 'Open').map((job) => ({ job, mappedAs: kindOf.get(job.id) ?? null }));
  }, [jobs, mappings, mappedJobIds]);
  const pickerOptions = useMemo<ComboboxOption[]>(() => options.map((o, i) => ({
    value: String(i),
    label: o.job.title?.trim() || 'Untitled job',
    disabled: o.mappedAs !== null,
    tag: o.mappedAs === 'shared' ? 'Live' : o.mappedAs ? 'Mapped' : undefined,
    group: o.mappedAs ? MAPPED_GROUP[o.mappedAs] : undefined,
  })), [options]);
  const chosen = jobKey === '' ? null : (options[Number(jobKey)] ?? null);

  const openDialog = () => {
    setJobKey('');
    setBotChoice('');
    setDialogError(null);
    setDone(null);
    setDialogOpen(true);
    onReloadJobs();
  };

  const save = async () => {
    if (!chosen || chosen.mappedAs !== null || saving) return;
    setSaving(true);
    setDialogError(null);
    try {
      const title = chosen.job.title?.trim();
      await api.createAshbyInterviewMapping({
        external_job_id: chosen.job.id,
        ...(title ? { label: title.slice(0, 120) } : {}),
      });
      setDialogOpen(false);
      const bot = lexyBots && botChoice ? liveBots.find((b) => b.id === botChoice) ?? null : null;
      let note = '';
      setAttachWarning(null);
      if (bot) {
        try {
          await attachLexyBotJob(bot.id, chosen.job.id, false);
          note = ` It uses ${bot.name}.`;
        } catch {
          setAttachWarning("The job was added, but the interview could not be set. Set it from the job's row.");
        }
      }
      setDone(`${title || 'The job'} is live for AI screening.${note}`);
      await onChanged();
      void readInterviews();
    } catch (e) {
      setDialogError(interviewMappingErrorCopy(e));
    } finally {
      setSaving(false);
    }
  };

  const act = async (m: AshbyMcMapping, run: () => Promise<unknown>, message: string) => {
    setBusyId(m.id);
    setRowError(null);
    setDone(null);
    try {
      await run();
      setDone(message);
      await onChanged();
    } catch (e) {
      setRowError({ id: m.id, message: interviewMappingErrorCopy(e) });
    } finally {
      setBusyId(null);
    }
  };

  const total = rows.length + shared.length;
  const live = rows.filter((m) => m.status === 'enabled').length + shared.length;
  const paused = rows.filter((m) => m.status === 'paused').length;
  const summary = loaded && total > 0
    ? [live ? `${live} live` : null, paused ? `${paused} paused` : null].filter(Boolean).join(', ')
    : undefined;

  return (
    <GlassPanel level="ruled">
      <SectionHeader
        level={2}
        title="AI screening jobs"
        meta={loaded ? <span className="text-label tabular-nums text-ink-tertiary">{total}</span> : undefined}
        description={summary}
        actions={
          <Button ref={addTrigger} variant="primary" className={TOUCH} onClick={openDialog} aria-haspopup="dialog">
            Add mapping
          </Button>
        }
      />
      <div role="status" className={done ? 'mt-3' : undefined}>
        {done && <InlineNotice tone="success" role="none">{done}</InlineNotice>}
      </div>
      {attachWarning && (
        <InlineNotice tone="warning" role="alert" className="mt-3">
          {attachWarning}
        </InlineNotice>
      )}

      {loaded && total === 0 ? (
        <EmptyPanel
          compact
          className="mt-4"
          title="No jobs are open for AI screening yet."
          hint="Add a live Ashby job so its candidates can book the R1 interview with Lexy."
        />
      ) : (
        <ul className="mt-2 divide-y divide-[var(--rule)]" aria-label="AI screening jobs">
          {rows.map((m) => {
            const name = nameOf(m);
            const isLive = m.status === 'enabled';
            const menu: OverflowMenuItem[] = [{
              key: 'delete',
              label: 'Delete',
              tone: 'danger',
              disabled: isLive || busyId === m.id,
              disabledReason: isLive ? 'Pause it first' : undefined,
              onSelect: () => setDeleting(m),
            }];
            return (
              <li key={m.id} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-2 py-3 sm:grid-cols-[1fr_auto_auto]">
                <div className="min-w-0">
                  <p className="min-w-0 truncate text-label font-medium text-ink">{name}</p>
                  {interviewLine(m.externalJobId, name)}
                </div>
                <div className="justify-self-end">
                  <StatusBadge tone={isLive ? 'success' : 'neutral'}>{isLive ? 'Live' : 'Paused'}</StatusBadge>
                </div>
                <div className="col-span-2 flex items-center gap-2 sm:col-span-1 sm:justify-end">
                  <Button
                    className={cx('min-w-[5.5rem]', TOUCH)}
                    disabled={busyId === m.id}
                    onClick={() => void act(m,
                      () => (isLive ? api.pauseAshbyMapping(m.id) : api.resumeAshbyMapping(m.id)),
                      isLive ? `${name} is paused.` : `${name} is live again.`)}
                  >
                    {isLive ? 'Pause' : 'Resume'}
                  </Button>
                  <OverflowMenu label={`More actions for ${name}`} items={menu} />
                </div>
                {rowError?.id === m.id && (
                  <div className="col-span-full">
                    <InlineNotice tone="danger" role="alert">{rowError.message}</InlineNotice>
                  </div>
                )}
              </li>
            );
          })}
          {shared.map((m) => (
            <li key={m.id} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-2 py-3">
              <div className="min-w-0">
                <p className="truncate text-label font-medium text-ink">{nameOf(m)}</p>
                <p className="mt-0.5 text-label text-ink-secondary">
                  Christy calls and Lexy interviews both run on this job. Pause it in TA Screening to stop both.
                </p>
                {interviewLine(m.externalJobId, nameOf(m))}
              </div>
              <StatusBadge tone="success">Live</StatusBadge>
            </li>
          ))}
        </ul>
      )}

      <Dialog
        open={dialogOpen}
        onClose={() => { if (!saving) setDialogOpen(false); }}
        idPrefix="ashby-interview-mapping"
        title="Add AI screening job"
        description="Candidates with an application on this job can book the R1 interview with Lexy. It goes live at once. No agent is attached and no phone screening runs."
        returnFocusRef={addTrigger}
        busy={saving}
      >
        <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div className="flex flex-col gap-1.5">
            <label id="ashby-interview-job-label" htmlFor="ashby-interview-job" className="text-label font-medium text-ink">
              Ashby job
            </label>
            <Combobox
              id="ashby-interview-job"
              labelId="ashby-interview-job-label"
              value={jobKey}
              onChange={setJobKey}
              options={pickerOptions}
              placeholder={jobsStatus === 'loading' ? 'Loading jobs from Ashby…' : jobsStatus === 'error' ? 'Jobs unavailable' : 'Choose a job'}
              searchLabel="Search open jobs"
              listLabel="Open Ashby jobs"
              noun={['job', 'jobs']}
              loading={jobsStatus === 'loading'}
              disabled={saving || jobsStatus !== 'ready' || options.length === 0}
            />
            {jobsStatus === 'ready' && options.length === 0 && (
              <p className="text-label text-ink-secondary">Ashby has no open jobs right now.</p>
            )}
            {jobsStatus === 'error' && (
              <p className="text-label text-ink-secondary">
                Ashby jobs could not load.{' '}
                <button type="button" className="underline" onClick={onReloadJobs}>Try again</button>
              </p>
            )}
          </div>
          {lexyBots && (
            <div className="flex flex-col gap-1.5">
              <label id="ashby-interview-bot-label" htmlFor="ashby-interview-bot" className="text-label font-medium text-ink">
                Interview
              </label>
              <Combobox
                id="ashby-interview-bot"
                labelId="ashby-interview-bot-label"
                value={botChoice}
                onChange={setBotChoice}
                options={interviewOptions(liveBots)}
                placeholder={MOCK_CALL_LABEL}
                searchLabel="Search interviews"
                listLabel="Interviews"
                noun={['interview', 'interviews']}
                disabled={saving || interviewRead !== 'ready'}
              />
              <p className="text-label text-ink-secondary">
                {interviewRead === 'error'
                  ? 'Interview bots could not load, so this job uses the mock call role-play. You can change it from its row.'
                  : 'The mock call role-play, or one of your live interview bots.'}
              </p>
            </div>
          )}
          {dialogError && <InlineNotice tone="danger" role="alert">{dialogError}</InlineNotice>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" className={TOUCH} disabled={saving} onClick={() => setDialogOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" className={TOUCH} disabled={!chosen || chosen.mappedAs !== null} loading={saving}>
              Make it live
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        idPrefix="ashby-interview-delete"
        title="Delete this AI screening job?"
        description="Candidates of this job can no longer book the R1 interview. Bookings already made stay as they are."
        returnFocusRef={addTrigger}
        busy={busyId !== null}
      >
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" className={TOUCH} onClick={() => setDeleting(null)}>Keep it</Button>
          <Button
            type="button"
            variant="primary"
            className={TOUCH}
            onClick={() => {
              const m = deleting;
              setDeleting(null);
              if (m) void act(m, () => api.archiveAshbyMapping(m.id), `${nameOf(m)} is deleted.`);
            }}
          >
            Delete
          </Button>
        </div>
      </Dialog>

      {lexyBots && changing && (
        <ChangeJobInterviewDialog
          open
          externalJobId={changing.externalJobId}
          jobName={changing.name}
          current={interviewOf?.get(changing.externalJobId) ?? null}
          bots={liveBots}
          returnFocusRef={changeTrigger}
          onClose={() => setChanging(null)}
          onDone={(message) => {
            setChanging(null);
            setDone(message);
            void readInterviews();
          }}
        />
      )}
    </GlassPanel>
  );
}
