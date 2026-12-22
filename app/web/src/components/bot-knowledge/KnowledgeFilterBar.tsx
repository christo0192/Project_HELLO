/**
 * Bot knowledge (M057): the filters shared by Knowledge and Teach the bot. Bot (All, Christy, Lexy),
 * job (All jobs or one), and, on Knowledge only, "Show archived".
 */
import { useId } from 'react';
import type { KnowledgeJob } from '../../lib/bot-knowledge-types';
import { Combobox, SegmentedControl } from '../design';
import { COPY } from './botKnowledgeCopy';

export type BotFilter = 'all' | 'christy' | 'lexy';

export interface KnowledgeFilterBarProps {
  bot: BotFilter;
  onBot: (bot: BotFilter) => void;
  job: string | null;
  onJob: (job: string | null) => void;
  jobs: readonly KnowledgeJob[];
  archived?: boolean;
  onArchived?: (on: boolean) => void;
}

export function KnowledgeFilterBar({ bot, onBot, job, onJob, jobs, archived, onArchived }: KnowledgeFilterBarProps) {
  const uid = useId().replace(/:/g, '');
  const jobId = `bk-filter-job-${uid}`;
  const archivedId = `bk-filter-archived-${uid}`;
  return (
    <div className="flex min-w-0 flex-wrap items-end gap-x-4 gap-y-3">
      <div className="flex flex-col gap-1.5">
        <span className="form-label" aria-hidden="true">
          {COPY.botFilter}
        </span>
        <SegmentedControl<BotFilter>
          ariaLabel={COPY.botFilter}
          value={bot}
          onChange={onBot}
          options={[
            { value: 'all', label: COPY.allBots },
            { value: 'christy', label: 'Christy' },
            { value: 'lexy', label: 'Lexy' },
          ]}
        />
      </div>
      <div className="flex min-w-0 max-w-full flex-col gap-1.5 sm:w-72">
        <label id={`${jobId}-label`} htmlFor={jobId} className="form-label">
          {COPY.jobFilter}
        </label>
        <Combobox
          id={jobId}
          labelId={`${jobId}-label`}
          value={job ?? ''}
          onChange={(next) => onJob(next === '' ? null : next)}
          options={[{ value: '', label: COPY.allJobs }, ...jobs.map((j) => ({ value: j.id, label: j.name }))]}
          placeholder={COPY.allJobs}
          searchLabel="Search jobs"
          listLabel="Jobs"
          noun={['job', 'jobs']}
          size="md"
          floating
        />
      </div>
      {onArchived && (
        <div className="flex h-9 items-center gap-2">
          <input
            id={archivedId}
            data-bk-show-archived=""
            type="checkbox"
            checked={archived === true}
            onChange={(e) => onArchived(e.target.checked)}
            className="h-4 w-4 rounded border-[var(--control)] accent-[var(--info)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2"
          />
          <label htmlFor={archivedId} className="text-sm text-ink">
            {COPY.showArchived}
          </label>
        </div>
      )}
    </div>
  );
}
