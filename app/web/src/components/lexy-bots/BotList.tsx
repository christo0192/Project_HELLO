/**
 * The Lexy bots on the Agents page's Lexy side (design 1.1 item 1): the built-in mock call role-play
 * first, then each structured bot with its status, its estimated length against its limit, how many jobs
 * use it, and when it last changed. One surface, rows split by hairlines, as the Agents list.
 */
import { Link } from 'react-router-dom';
import { StatusBadge, cx } from '../design';
import type { StatusTone } from '../design';
import { formatDate } from '../../lib/datetime';
import { estimateMinutes } from '../../lib/lexy-bots-estimate';
import type { LexyBotStatus, LexyBotSummary } from '../../lib/lexy-bots';

export const STATUS_WORDS: Record<LexyBotStatus, { label: string; tone: StatusTone }> = {
  draft: { label: 'Draft', tone: 'neutral' },
  live: { label: 'Live', tone: 'success' },
  archived: { label: 'Archived', tone: 'closed' },
};

/**
 * One word per state, the same in the list, the editor's badge and its banner: "Draft" for a bot never
 * published, "Offline" for one published before and taken offline.
 */
export function statusWordsFor(status: LexyBotStatus, published: boolean): { label: string; tone: StatusTone } {
  if (status === 'draft' && published) return { label: 'Offline', tone: 'neutral' };
  return STATUS_WORDS[status];
}

const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-6 gap-y-2 py-4 md:grid-cols-[minmax(0,1fr)_14rem_6rem]';

export function BotList({ roleplayName, bots, headingId }: { roleplayName: string; bots: LexyBotSummary[]; headingId: string }) {
  return (
    <ul role="list" aria-labelledby={headingId} className="mt-2 divide-y divide-glass-ring">
      <li className={ROW} data-lexy-bot="roleplay">
        <div className="min-w-0">
          <h3 className="text-section text-ink">{roleplayName}</h3>
          <p className="text-label text-ink-secondary">Used on every job that has no interview bot</p>
        </div>
        <p className="col-span-2 row-start-2 text-label text-ink-tertiary md:col-span-1 md:col-start-2 md:row-start-1">
          Lexy plays a learner and the candidate sells the course. It cannot be edited.
        </p>
        <div className="col-start-2 row-start-1 justify-self-end md:col-start-3">
          <StatusBadge tone="ink">Built in</StatusBadge>
        </div>
      </li>
      {bots.map((bot) => {
        const status = statusWordsFor(bot.status, bot.latest_version !== null);
        const minutes = bot.estimate_seconds === null ? null : estimateMinutes(bot.estimate_seconds);
        const over = minutes !== null && bot.estimate_seconds !== null && bot.estimate_seconds > bot.max_minutes * 60;
        return (
          <li key={bot.id} className={ROW} data-lexy-bot={bot.id}>
            <div className="min-w-0">
              <h3 className="truncate text-section" title={bot.name}>
                <Link to={`/roles/lexy/${encodeURIComponent(bot.id)}`} className="textlink text-ink">
                  {bot.name || 'Untitled bot'}
                </Link>
              </h3>
              <p className="text-label text-ink-secondary">
                {bot.status === 'live' && bot.has_unpublished_changes ? 'Live, with changes not published yet' : 'Structured interview'}
              </p>
            </div>
            <div className="col-span-2 row-start-2 flex flex-col text-label md:col-span-1 md:col-start-2 md:row-start-1">
              <p className={cx('tabular-nums', over ? 'font-medium text-warning-text' : 'text-ink-secondary')}>
                {minutes === null ? `Up to ${bot.max_minutes} min` : `About ${minutes} min of ${bot.max_minutes} min${over ? ', over the limit' : ''}`}
              </p>
              <p className="tabular-nums text-ink-secondary">
                Used on {bot.jobs_count} {bot.jobs_count === 1 ? 'job' : 'jobs'}
              </p>
              {bot.updated_at && <p className="text-ink-tertiary">Changed {formatDate(bot.updated_at)}</p>}
            </div>
            <div className="col-start-2 row-start-1 justify-self-end md:col-start-3">
              <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
