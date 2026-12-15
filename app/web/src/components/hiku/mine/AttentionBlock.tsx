/**
 * "Needs you today" on the Ask Hiku home page (R71 item 3, design M1). It loads after the page (its own
 * query; the page never waits for it), uses no model call, and refreshes at most once a minute (the server
 * builds it at most once a minute per user too). An item the server could not check says so; nothing due is
 * one plain line. Names are text only. Keyboard: every row with a page is one link.
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Skeleton } from '../../design';
import { MINE_COPY, MINE_KEYS, mineApi, type AttentionItem } from '../../../lib/hiku/mine';

const ATTENTION_REFRESH_MS = 60_000;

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
    staleTime: ATTENTION_REFRESH_MS,
    refetchInterval: ATTENTION_REFRESH_MS,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const attention = query.data?.attention ?? null;
  // Only what is due, or could not be checked; a zero is not news.
  const shown = attention ? attention.items.filter((i) => i.state === 'unavailable' || (i.count ?? 0) > 0) : [];
  return (
    <section aria-labelledby="hiku-attention-heading" data-hiku-attention="" className="w-full rounded-card border border-line-strong bg-surface px-3 py-3 text-left sm:px-4">
      <h2 id="hiku-attention-heading" className="px-2 text-sm font-semibold text-ink">
        {MINE_COPY.attentionHeading}
      </h2>
      <div aria-live="polite" aria-busy={query.isLoading || undefined} className="mt-1">
        {query.isLoading ? (
          <div className="space-y-2 px-2 py-1" aria-label={MINE_COPY.attentionLoading} role="status">
            <Skeleton height={18} width="70%" />
            <Skeleton height={18} width="55%" />
          </div>
        ) : query.isError || !attention ? (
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
