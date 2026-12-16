/**
 * The Candidates colour bar (owner, 2026-12-16): one bar split into the eight candidate
 * groups, and under it, always on screen, one entry per group with its colour, name,
 * count and share. No hover is needed to read anything.
 *
 * IT IS THE FILTER. A press on an entry, or on its block in the bar, shows only that
 * group; a second press clears it; several can be chosen together. Each entry is a real
 * button with `aria-pressed`, and a chosen entry is drawn filled with a tick, so the
 * choice never rests on colour alone. The blocks are a pointer shortcut only (hidden from
 * assistive tech and out of the tab order): the entries are the real targets, at least
 * 44px tall on a touch screen. All eight entries are always drawn, a zero included, so
 * the reader sees "0" before pressing it.
 *
 * DISCONNECTED, when chosen, shows its sub-statuses under the entries, each with its
 * count and each a toggle of its own; they add up to Disconnected's count.
 *
 * IT ADDS UP. The eight counts are drawn against their own sum, the total printed above
 * the bar, so the blocks fill the bar exactly and the numbers under it add up to that
 * total. A tiny group keeps a block wide enough to see and press. While the counts are
 * not known no bar is drawn and the entries carry no numbers.
 */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { cx } from '../design/cx';
import { markVar } from '../design/tones';
import { formatShare } from './PipelineBar';
import {
  CANDIDATE_GROUP_LABEL,
  CANDIDATE_GROUP_MARK,
  CANDIDATE_GROUP_ORDER,
  disconnectedSubLabel,
  orderedSubs,
  type CandidateGroup,
  type GroupCounts,
} from './candidateGroupView';

export interface CandidateGroupBarProps {
  /** Null while the counts are not known: no bar, no numbers. */
  counts: GroupCounts | null;
  selected: readonly CandidateGroup[];
  onToggle: (group: CandidateGroup) => void;
  /** The chosen Disconnected sub-statuses. */
  selectedSubs: readonly string[];
  onToggleSub: (sub: string) => void;
  /** Whether a sub-status can be chosen (the address accepts it). */
  canChooseSub?: (sub: string) => boolean;
  /** The counts stop at the server's search cap: the total reads "N+". */
  capped?: boolean;
  /** A newer read is out. */
  busy?: boolean;
  /** Under the entries: a caveat. */
  footnote?: ReactNode;
  className?: string;
}

function Tick() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  );
}

// `data-fill`: under forced colours a fill would be dropped; the class keeps every key and block drawn (index.css).
const SWATCH = 'data-fill h-3 w-3 shrink-0 rounded-sm border border-[var(--c-control-border)]';

export function CandidateGroupBar({
  counts,
  selected,
  onToggle,
  selectedSubs,
  onToggleSub,
  canChooseSub = () => true,
  capped = false,
  busy = false,
  footnote,
  className,
}: CandidateGroupBarProps) {
  const total = counts?.total ?? null;
  const drawn = counts ? CANDIDATE_GROUP_ORDER.filter((g) => counts.counts[g] > 0) : [];
  const anySelected = selected.length > 0;
  const showSubs = selected.includes('disconnected');
  const subs = counts && showSubs ? orderedSubs(counts.subs, selectedSubs) : [];
  const totalText = total === null ? null : `${total.toLocaleString()}${capped ? '+' : ''}`;
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  const subHeadingId = `${baseId}-sub`;

  return (
    <div data-group-bar="" aria-busy={busy || undefined} className={className}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 id={headingId} className="text-label font-semibold text-[var(--c-ink)]">
          Candidates by status
        </h3>
        {totalText !== null && (
          <p className="text-label text-[var(--c-ink-secondary)]" data-group-total="">
            Total <span className="font-semibold tabular-nums text-[var(--c-ink)]">{totalText}</span>
          </p>
        )}
      </div>

      {total !== null && total > 0 && (
        <div
          aria-hidden="true"
          data-group-track=""
          className="mt-2 flex h-4 w-full overflow-hidden rounded-control border border-[var(--c-control-border)] bg-[var(--c-surface)] p-0.5"
        >
          {drawn.map((group, i) => {
            const value = counts!.counts[group];
            const on = selected.includes(group);
            return (
              <span
                key={group}
                data-group-segment={group}
                onClick={() => onToggle(group)}
                className="data-fill block h-full min-w-2 cursor-pointer transition-opacity duration-hover motion-reduce:transition-none"
                style={{
                  // Shrinks with the others when tiny blocks take their minimum width, so the row
                  // never runs past the track.
                  flex: `0 1 ${(value / total) * 100}%`,
                  backgroundColor: markVar(CANDIDATE_GROUP_MARK[group]),
                  opacity: anySelected && !on ? 0.35 : 1,
                  // A chosen block is outlined in ink too, so it reads as chosen whatever its colour.
                  boxShadow: anySelected && on ? 'inset 0 0 0 2px var(--c-ink)' : undefined,
                  // A 2px paper gap between neighbours, inside the block so its share stays exact.
                  borderLeft: i > 0 ? 'calc(2px / var(--app-zoom, 1)) solid var(--c-surface)' : undefined,
                }}
              />
            );
          })}
        </div>
      )}

      <div
        role="group"
        aria-labelledby={headingId}
        className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-4 xl:grid-cols-8"
      >
        {CANDIDATE_GROUP_ORDER.map((group) => {
          const on = selected.includes(group);
          const value = counts ? counts.counts[group] : null;
          return (
            <button
              key={group}
              type="button"
              aria-pressed={on}
              data-group-entry={group}
              onClick={() => onToggle(group)}
              className={cx(
                'flex min-h-11 min-w-0 flex-col justify-center gap-0.5 rounded-control border px-2.5 py-1 text-left transition-colors duration-hover sm:min-h-10 [@media(pointer:coarse)]:min-h-11',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                on
                  ? 'border-[var(--c-accent)] bg-[var(--c-accent)] text-[var(--c-data-label-inside)]'
                  : 'border-[var(--c-control-border)] bg-[var(--c-surface)] text-[var(--c-ink)] hover:bg-[var(--c-border-light)]',
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-label font-medium">
                <span
                  aria-hidden="true"
                  className={SWATCH}
                  style={{
                    backgroundColor: markVar(CANDIDATE_GROUP_MARK[group]),
                    // A ring in the button's own text colour when pressed, so the key never vanishes on the fill.
                    boxShadow: on ? '0 0 0 1.5px var(--c-data-label-inside)' : undefined,
                  }}
                />
                <span className="min-w-0 truncate">{CANDIDATE_GROUP_LABEL[group]}</span>
                {on && <Tick />}
              </span>
              {value !== null && total !== null && (
                <span className="flex items-baseline gap-1.5 pl-[1.125rem] text-label tabular-nums">
                  <span className="font-semibold" data-group-count={group}>
                    {value.toLocaleString()}
                  </span>
                  <span className={on ? undefined : 'text-[var(--c-ink-secondary)]'} data-group-share={group}>
                    {formatShare(value, total)}
                  </span>
                </span>
              )}
            </button>
          );
        })}
      </div>

      {showSubs && counts && (
        <div className="mt-2.5 border-t border-[var(--c-border)] pt-2">
          <p id={subHeadingId} className="text-xs font-medium text-[var(--c-ink-secondary)]">
            Disconnected, by reason
          </p>
          {subs.length === 0 ? (
            <p className="mt-1 text-xs text-[var(--c-ink-secondary)]">Nobody is disconnected here.</p>
          ) : (
            <div role="group" aria-labelledby={subHeadingId} className="mt-1 flex flex-wrap gap-1.5">
              {subs.map(([sub, value]) => {
                const on = selectedSubs.includes(sub);
                const label = disconnectedSubLabel(sub);
                const body = (
                  <>
                    <span className="min-w-0">{label}</span>
                    {on && <Tick />}
                    <span className="font-semibold tabular-nums" data-sub-count={sub}>
                      {value.toLocaleString()}
                    </span>
                  </>
                );
                const chip = cx(
                  'inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-control border px-2.5 text-label [@media(pointer:coarse)]:min-h-11',
                  on
                    ? 'border-[var(--c-accent)] bg-[var(--c-accent)] text-[var(--c-data-label-inside)]'
                    : 'border-[var(--c-control-border)] bg-[var(--c-surface)] text-[var(--c-ink)]',
                );
                if (!canChooseSub(sub)) {
                  return (
                    <span key={sub} className={chip} data-group-sub={sub}>
                      {body}
                    </span>
                  );
                }
                return (
                  <button
                    key={sub}
                    type="button"
                    aria-pressed={on}
                    data-group-sub={sub}
                    onClick={() => onToggleSub(sub)}
                    className={cx(
                      chip,
                      'transition-colors duration-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                      !on && 'hover:bg-[var(--c-border-light)]',
                    )}
                  >
                    {body}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {footnote && <p className="mt-1.5 text-xs leading-5 text-[var(--c-ink-secondary)]">{footnote}</p>}
    </div>
  );
}
