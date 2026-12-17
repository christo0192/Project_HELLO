/**
 * "Needs you today" on the Ask Hiku home page (R71 item 3, design M1). It loads after the page (its own
 * query; the page never waits for it) and uses no model call. No polling (review S3): it loads when the home
 * page opens and on the Refresh button, never on focus (no-focus-refetch.test.ts) (the server
 * builds it at most once a minute per user whatever is asked). An item the server could not check says so; nothing due is
 * one plain line. Names are text only. Keyboard: every row with a page is one link.
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Button, Skeleton } from '../../design';
import { MINE_COPY, MINE_KEYS, mineApi, type AttentionItem } from '../../../lib/hiku/mine';

const ATTENTION_STALE_MS = 5 * 60_000;

function Row({ item }: { item: AttentionItem }) {
  const label = MINE_COPY.attentionLabel[item.code];
  const unavailable = item.state === 'unavailable';
  const extra = item.count !== null && item.more && item.count > item.names.length ? item.count - item.names.length : 0;
  const body = (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex items-baseline gap-2">
        <span className="min-w-[2ch] text-right font-semibold tabular-nums text-ink" aria-hidden={unavailable || undefined}>
          {unavailable ? '–' : item.code === 'calling_halted' ? '' : item.count}
        </span>
        <span className="text-sm text-ink">{label}</span>
      </span>
      {unavailable ? (
        <span className="pl-[calc(2ch+0.5rem)] text-label text-ink-secondary">{MINE_COPY.couldNotCheck}</span>
      ) : (
        <>
          {item.reason && <span className="pl-[calc(2ch+0.5rem)] text-label text-ink-secondary">{MINE_COPY.haltReason(item.reason)}</span>}
          {item.names.length > 0 && (
            <span className="pl-[calc(2ch+0.5rem)] text-label text-ink-secondary [overflow-wrap:anywhere]">
              {item.names.join(', ')}
              {extra > 0 ? `, ${MINE_COPY.andMore(extra)}` : ''}
            </span>
          )}
          {item.ashby && item.ashby.unknown > 0 && (
            <span className="pl-[calc(2ch+0.5rem)] text-label text-ink-secondary [overflow-wrap:anywhere]">
              {MINE_COPY.ashbyUnknown(item.ashby.unknown)}
              {item.ashby.unknown_names.length > 0 ? `: ${item.ashby.unknown_names.join(', ')}` : ''}
            </span>
          )}
        </>
      )}
    </span>
  );
  return (
    <li>
      {item.link ? (
        <Link
          to={item.link}
          className="flex min-h-11 items-start gap-3 rounded-control px-2 py-2 transition-colors duration-hover hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
        >
          {body}
          <span className="sr-only">{MINE_COPY.open}</span>
        </Link>
      ) : (
        <div className="flex min-h-11 items-start gap-3 px-2 py-2">{body}</div>
      )}
    </li>
  );
}

export function AttentionBlock() {
  const query = useQuery({
    queryKey: MINE_KEYS.attention,
    queryFn: () => mineApi.attention(),
    staleTime: ATTENTION_STALE_MS,
    retry: false,
  });
  const attention = query.data?.attention ?? null;
  // A read that fails (404 while switched off, 500) leaves the home page exactly as it was before.
  if (query.isError) return null;
  // Only what is due, or could not be checked; a zero is not news.
  const shown = attention ? attention.items.filter((i) => i.state === 'unavailable' || (i.count ?? 0) > 0) : [];
  return (
    <section aria-labelledby="hiku-attention-heading" data-hiku-attention="" className="w-full rounded-card border border-line-strong bg-surface px-3 py-3 text-left sm:px-4">
      <div className="flex items-center justify-between gap-2 px-2">
        <h2 id="hiku-attention-heading" className="text-sm font-semibold text-ink">
          {MINE_COPY.attentionHeading}
        </h2>
        <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-0" loading={query.isFetching && !query.isLoading} onClick={() => void query.refetch()} aria-label={MINE_COPY.refreshLabel}>
          {MINE_COPY.refresh}
        </Button>
      </div>
      <div aria-live="polite" aria-busy={query.isLoading || undefined} className="mt-1">
        {query.isLoading ? (
          <div className="space-y-2 px-2 py-1" aria-label={MINE_COPY.attentionLoading} role="status">
            <Skeleton height={18} width="70%" />
            <Skeleton height={18} width="55%" />
          </div>
        ) : !attention ? (
          <p className="px-2 py-1 text-label text-ink-secondary">{MINE_COPY.attentionFailed}</p>
        ) : shown.length === 0 ? (
          <p className="px-2 py-1 text-sm text-ink-secondary">{MINE_COPY.attentionQuiet}</p>
        ) : (
          <ul className="divide-y divide-line">
            {shown.map((item) => (
              <Row key={item.code} item={item} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
