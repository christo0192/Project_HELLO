/**
 * Sources (M067): one source in the list. A card on a phone, one row with its buttons at the right on a
 * wide screen. The first button always opens the source, so focus has somewhere to go when another button
 * leaves (a reading starts, a job is chosen). Every button's name carries the source's own name.
 */
import type { SourceRow } from '../../lib/bot-sources-types';
import { isBeingRead } from '../../lib/bot-sources';
import { Button, InlineNotice } from '../design';
import { SOURCES_COPY, tryAgainHelps } from './botSourcesCopy';
import { LONG_TEXT, SourceChips, SourceLines, sourceDates, sourceOrigin, type JobName } from './SourceParts';

export interface SourceActions {
  onOpen: (row: SourceRow) => void;
  onReadAgain: (row: SourceRow) => void;
  onNewCopy: (row: SourceRow, opener: HTMLElement) => void;
  onChooseJob: (row: SourceRow, opener: HTMLElement) => void;
  onArchive: (row: SourceRow, opener: HTMLElement) => void;
  onRestore: (row: SourceRow, opener: HTMLElement) => void;
  onDelete: (row: SourceRow, opener: HTMLElement) => void;
}

/** The buttons that do not depend on where the source is shown (the list or its own page). */
export function SourceButtons({ row, busy, actions, inReview = false }: { row: SourceRow; busy: boolean; actions: SourceActions; inReview?: boolean }) {
  const archived = row.status === 'archived';
  const reading = isBeingRead(row);
  const failed = row.read.state === 'failed';
  const name = row.label;
  // A press while something runs does nothing, and the button keeps focus (`disabled` would drop it).
  const press = (run: (opener: HTMLElement) => void) => (e: { currentTarget: HTMLElement }) => {
    if (!busy) run(e.currentTarget);
  };
  const wait = busy || undefined;
  const canRead = !archived && !reading && row.kind === 'link' && (!failed || tryAgainHelps(row.read.code));
  const canCopy = !archived && !reading && row.kind !== 'link' && (failed || inReview);
  const canChooseJob = !archived && (row.job_removed || (inReview && !row.live));
  return (
    <>
      {canChooseJob && (
        <Button size="sm" variant={row.job_removed ? 'primary' : 'secondary'} aria-disabled={wait} aria-label={`${row.job_removed ? SOURCES_COPY.chooseJob : SOURCES_COPY.changeJob}: ${name}`} onClick={press((o) => actions.onChooseJob(row, o))}>
          {row.job_removed ? SOURCES_COPY.chooseJob : SOURCES_COPY.changeJob}
        </Button>
      )}
      {canRead && (
        <Button size="sm" variant="secondary" aria-disabled={wait} aria-label={`${failed ? SOURCES_COPY.tryAgain : SOURCES_COPY.readAgain}: ${name}`} onClick={press(() => actions.onReadAgain(row))}>
          {failed ? SOURCES_COPY.tryAgain : SOURCES_COPY.readAgain}
        </Button>
      )}
      {canCopy && (
        <Button size="sm" variant="secondary" aria-disabled={wait} aria-label={`${SOURCES_COPY.newCopy}: ${name}`} onClick={press((o) => actions.onNewCopy(row, o))}>
          {SOURCES_COPY.newCopy}
        </Button>
      )}
      {!archived && (
        <Button size="sm" variant="ghost" aria-disabled={wait} aria-label={`${SOURCES_COPY.archive}: ${name}`} onClick={press((o) => actions.onArchive(row, o))}>
          {SOURCES_COPY.archive}
        </Button>
      )}
      {archived && (
        <>
          <Button size="sm" variant="primary" aria-disabled={wait} aria-label={`${SOURCES_COPY.restore}: ${name}`} onClick={press((o) => actions.onRestore(row, o))}>
            {SOURCES_COPY.restore}
          </Button>
          <Button size="sm" variant="danger-quiet" aria-disabled={wait} aria-label={`${SOURCES_COPY.remove}: ${name}`} onClick={press((o) => actions.onDelete(row, o))}>
            {SOURCES_COPY.remove}
          </Button>
        </>
      )}
    </>
  );
}

export interface SourceCardProps {
  row: SourceRow;
  switchedOn: boolean;
  jobName: JobName;
  busy: boolean;
  /** What went wrong with the last press on this card. */
  problem: string | null;
  actions: SourceActions;
}

export function SourceCard({ row, switchedOn, jobName, busy, problem, actions }: SourceCardProps) {
  const review = row.waiting !== null && row.status !== 'archived';
  const origin = sourceOrigin(row);
  return (
    <article className="glass-sunken min-w-0 space-y-3 rounded-control p-4" aria-label={row.label} data-source-id={row.id} data-status={row.status}>
      <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-start lg:justify-between lg:gap-6">
        <div className="min-w-0 flex-1 space-y-2">
          <h3 className={`${LONG_TEXT} text-sm font-medium text-ink`}>{row.label}</h3>
          {origin && <p className={`${LONG_TEXT} line-clamp-2 text-meta text-ink-tertiary`}>{origin}</p>}
          <SourceChips row={row} switchedOn={switchedOn} jobName={jobName} />
          <SourceLines row={row} />
          <p className={`${LONG_TEXT} text-meta text-ink-tertiary`}>{sourceDates(row)}</p>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 lg:max-w-[22rem] lg:justify-end">
          <Button size="sm" variant={review ? 'primary' : 'secondary'} aria-label={`${review ? SOURCES_COPY.review : SOURCES_COPY.open}: ${row.label}`} onClick={() => actions.onOpen(row)}>
            {review ? SOURCES_COPY.review : SOURCES_COPY.open}
          </Button>
          <SourceButtons row={row} busy={busy} actions={actions} />
        </div>
      </div>
      {problem && (
        <InlineNotice tone="danger" role="alert">
          {problem}
        </InlineNotice>
      )}
    </article>
  );
}
