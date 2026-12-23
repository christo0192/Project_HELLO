/**
 * The Changes tab (design 1.1 item 9): every published version (number, who, when, what changed) and the
 * bot's status and job events. "Copy into draft" puts a version's questions, scorecard and spoken settings
 * (from this answer) back in the draft through the normal draft save; publishing it makes a new version.
 */
import { Button, ErrorPanel, LoadingPanel } from '../design';
import { LEXY_HISTORY_STALE_MS, getLexyBotHistory, lexyBotErrorCopy, lexyBotKeys } from '../../lib/lexy-bots';
import type { LexyVersion } from '../../lib/lexy-bots';
import { useAppQuery, useQueryPrefix } from '../../lib/query/scope';
import { formatDateTime } from '../../lib/datetime';
import { TOUCH } from './TopicCard';

export function BotHistoryTab({ botId, canEdit, onCopy }: { botId: string; canEdit: boolean; onCopy: (version: LexyVersion) => void }) {
  const prefix = useQueryPrefix();
  const query = useAppQuery({
    queryKey: lexyBotKeys.history(prefix, botId),
    queryFn: ({ signal }) => getLexyBotHistory(botId, signal),
    staleTime: LEXY_HISTORY_STALE_MS,
  });
  if (query.isPending) return <LoadingPanel compact label="Loading changes…" />;
  if (query.error) {
    return <ErrorPanel compact message={lexyBotErrorCopy(query.error, 'Changes could not load.')} onRetry={() => void query.refetch()} />;
  }
  const { versions, events } = query.data;
  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="lexy-history-versions" className="flex flex-col gap-2">
        <h2 id="lexy-history-versions" className="text-section text-ink">Versions</h2>
        {versions.length === 0 ? (
          <p className="text-label text-ink-secondary">Nothing published yet. A version is made each time the bot goes live or changes are published.</p>
        ) : (
          <ol className="divide-y divide-[var(--rule)] border-y border-[var(--rule)]" aria-label="Versions">
            {versions.map((version) => (
              <li key={version.id ?? version.version} className="flex flex-wrap items-start justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-label font-medium text-ink">Version {version.version}</p>
                  <p className="text-meta text-ink-secondary">
                    {[version.created_by, version.created_at ? formatDateTime(version.created_at) : null].filter(Boolean).join(', ')}
                  </p>
                  {version.summary && <p className="mt-1 break-words text-label text-ink-secondary">{version.summary}</p>}
                </div>
                {canEdit && version.script && version.scorecard && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className={TOUCH}
                    aria-label={`Copy into draft: version ${version.version}`}
                    onClick={() => onCopy(version)}
                  >
                    Copy into draft
                  </Button>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>
      <section aria-labelledby="lexy-history-events" className="flex flex-col gap-2">
        <h2 id="lexy-history-events" className="text-section text-ink">Status and job changes</h2>
        {events.length === 0 ? (
          <p className="text-label text-ink-secondary">No changes yet.</p>
        ) : (
          <ol className="divide-y divide-[var(--rule)] border-y border-[var(--rule)]" aria-label="Status and job changes">
            {events.map((event, index) => (
              <li key={`${event.at ?? ''}-${index}`} className="py-2">
                <p className="break-words text-label text-ink">{event.text}</p>
                <p className="text-meta text-ink-secondary">
                  {[event.actor, event.at ? formatDateTime(event.at) : null].filter(Boolean).join(', ')}
                </p>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
