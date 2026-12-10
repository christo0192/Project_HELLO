/**
 * The Candidates "Filters" button and its panel (owner-approved picture "Filter A", 2026-12-10).
 *
 * WHAT MOVED. The rows of chips (13 statuses, the recommendation bar and its 3 chips, Intake, Resume)
 * left the page for one panel behind one button, because they crowded it. The behaviour is the chips'
 * own, unchanged: a tick applies at once (there is no Apply step; Done only closes), OR within a group
 * and AND across groups (`matchesCandidateFilters`), the same URL parameters, the same counts, and the
 * same rules for what is offered: a phone outcome other than "Abandoned: no answer" only when present or
 * selected, Intake and Resume only when the loaded rows carry them.
 *
 * THE PANEL. "Stage" on the left, in four groups (`STATUS_STAGE_GROUPS`); "AI recommendation", "Intake"
 * and "Resume" on the right. Every option is a real checkbox with its colour square, its label word for
 * word and its count. A fieldset with a legend names each group.
 *
 * WHERE IT IS. On a wide screen the panel is `absolute` under the toolbar row, inside the page, so it
 * needs no pointer maths and no screen coordinates: its left edge is the button's `offsetLeft`, held
 * inside the row (both element pixels, so a zoomed shell changes nothing). It may scroll inside, and is
 * never taller than the window allows. Below 640px it is a bottom sheet, portalled to `<body>` so no
 * ancestor can clip it.
 *
 * THE POP-UP CONTRACT is `useModal`'s (the app's Dialog and SlideOver): focus moves into the panel on
 * open and back to the button on close, Escape closes, Tab stays inside. An outside press closes it too.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../design/cx';
import { markVar, type MarkTone } from '../design/tones';
import { useModal } from '../design/useModal';
import { PipelineBar } from './PipelineBar';

export interface FilterOption {
  key: string;
  label: string;
  count: number;
  /** The colour square. Absent: no square (Intake, Resume). */
  tone?: MarkTone;
}

export interface FilterGroup {
  id: string;
  /** The heading, as the owner saw it. */
  label: string;
  options: readonly FilterOption[];
  selected: readonly string[];
  onToggle: (key: string) => void;
}

export interface CandidateFiltersPanelProps {
  /** "Stage": its four sub-groups. */
  stage: readonly FilterGroup[];
  /** "AI recommendation". */
  recommendation: FilterGroup;
  /** Candidates with a recommendation: the bar's total and the line under the options. */
  assessedTotal: number;
  /** "Intake" and "Resume", when the loaded rows carry them. */
  intake: FilterGroup | null;
  resume: FilterGroup | null;
  /** How many choices the panel holds, for the bubble. */
  activeCount: number;
  /** Clears what the panel holds. */
  onClearAll: () => void;
}

const SHEET_QUERY = '(max-width: 639.98px)';

function useSheet(): boolean {
  const [sheet] = useState(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(SHEET_QUERY).matches);
  return sheet;
}

function FilterIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true" className="h-4 w-4">
      <path d="M4 7h16M7 12h10M10 17h4" />
    </svg>
  );
}

export function CandidateFiltersButton(props: CandidateFiltersPanelProps & { rowRef: RefObject<HTMLElement | null> }) {
  const { activeCount, rowRef } = props;
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const name = activeCount > 0 ? `Filters, ${activeCount} active` : 'Filters';
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={name}
        aria-expanded={open}
        aria-controls={panelId}
        aria-haspopup="dialog"
        onClick={() => setOpen((was) => !was)}
        data-filters-button=""
        className={cx(
          'inline-flex min-h-9 w-full items-center justify-center gap-2 rounded-control border border-[var(--c-control-border)] bg-[var(--c-surface)] px-3 text-label font-medium text-[var(--c-ink)] sm:w-auto',
          'transition-colors duration-hover hover:bg-[var(--c-border-light)] [@media(pointer:coarse)]:min-h-11',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
        )}
      >
        <FilterIcon />
        Filters
        {activeCount > 0 && (
          <span
            aria-hidden="true"
            data-filters-count=""
            className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--c-accent)] px-1.5 text-xs font-semibold tabular-nums text-[var(--c-data-label-inside)]"
          >
            {activeCount}
          </span>
        )}
      </button>
      {open && <FiltersPanel {...props} id={panelId} buttonRef={buttonRef} rowRef={rowRef} onClose={() => setOpen(false)} />}
    </>
  );
}

function FiltersPanel({
  id,
  stage,
  recommendation,
  assessedTotal,
  intake,
  resume,
  onClearAll,
  onClose,
  buttonRef,
  rowRef,
}: CandidateFiltersPanelProps & {
  id: string;
  onClose: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
  rowRef: RefObject<HTMLElement | null>;
}) {
  const sheet = useSheet();
  const titleId = useId();
  const panelRef = useModal({ open: true, onClose, returnFocusRef: buttonRef });
  const [left, setLeft] = useState(0);

  // Under the button, kept inside the row. Element pixels only: offsetLeft and widths of the same box.
  useLayoutEffect(() => {
    if (sheet) return;
    const button = buttonRef.current;
    const row = rowRef.current;
    const panel = panelRef.current;
    if (!button || !row || !panel) return;
    setLeft(Math.max(0, Math.min(button.offsetLeft, row.clientWidth - panel.offsetWidth)));
  }, [sheet, buttonRef, rowRef, panelRef]);

  // An outside press closes it. The button toggles on its own.
  useLayoutEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      // The sheet's backdrop closes on its own click, which keeps focus going back to the button.
      if (target instanceof Element && target.closest('[data-filters-backdrop]')) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointer, true);
    return () => document.removeEventListener('pointerdown', onPointer, true);
  }, [onClose, panelRef, buttonRef]);

  const body = (
    <div
      ref={panelRef}
      id={id}
      role="dialog"
      aria-modal={sheet ? 'true' : undefined}
      aria-labelledby={titleId}
      tabIndex={-1}
      data-filters-panel={sheet ? 'sheet' : 'popover'}
      className={cx(
        'glass-modal flex flex-col focus:outline-none',
        sheet
          ? 'fixed inset-x-0 bottom-0 z-50 max-h-[85vh] rounded-b-none'
          : 'absolute top-full z-30 mt-2 w-[min(41rem,100%)] max-h-[min(36rem,calc(100vh-10rem))]',
      )}
      style={sheet ? { margin: 0 } : { left }}
    >
      <div className={cx('flex items-center justify-between', sheet ? 'border-b border-rule px-4 py-3' : 'sr-only')}>
        <h2 id={titleId} className="text-section text-ink">
          Filters
        </h2>
        {sheet && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close filters"
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-control text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true" className="h-5 w-5">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        )}
      </div>

      <div className={cx('min-h-0 flex-1 overflow-y-auto overscroll-contain', sheet ? 'px-4 py-3' : 'px-4 py-3')}>
        <div className={cx('grid gap-x-6 gap-y-4', sheet ? 'grid-cols-1' : 'grid-cols-2')}>
          <fieldset className={cx('min-w-0', !sheet && 'border-r border-rule pr-6')}>
            <legend className="text-label font-semibold text-ink">Stage</legend>
            {stage.map((group) => (
              <OptionGroup key={group.id} group={group} sub sheet={sheet} />
            ))}
          </fieldset>
          <div className="min-w-0 space-y-4">
            <fieldset className="min-w-0">
              <legend className="text-label font-semibold text-ink">{recommendation.label}</legend>
              <PipelineBar
                className="mt-2"
                label="Recommendations"
                legend="none"
                total={assessedTotal}
                segments={recommendation.options.map((option) => ({
                  key: option.key,
                  label: option.label,
                  value: option.count,
                  tone: option.tone ?? 'neutral',
                }))}
              />
              <Options group={recommendation} sheet={sheet} />
              {assessedTotal > 0 && (
                <p className="mt-1 text-xs text-ink-secondary">Of {assessedTotal.toLocaleString()} with a recommendation.</p>
              )}
            </fieldset>
            {intake && <OptionGroup group={intake} sheet={sheet} />}
            {resume && <OptionGroup group={resume} sheet={sheet} />}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-rule px-4 py-2.5">
        <button
          type="button"
          onClick={onClearAll}
          className="textlink rounded px-1 py-0.5 text-label font-medium text-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
        >
          Clear all
        </button>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex min-h-9 items-center rounded-control bg-[var(--c-accent)] px-4 text-label font-semibold text-[var(--c-data-label-inside)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-2 [@media(pointer:coarse)]:min-h-11"
        >
          Done
        </button>
      </div>
    </div>
  );

  if (!sheet) return body;
  // Portalled to <body> so no ancestor can clip it or turn `fixed` into `absolute`. The page's `--c-*`
  // colours live on `.candidate-scope` only, so the sheet carries that scope with it.
  return createPortal(
    <div className="candidate-scope">
      <div
        aria-hidden="true"
        data-filters-backdrop=""
        className="fixed inset-0 z-40 bg-black/30"
        style={{ margin: 0 }}
        // No focus change on the press, so closing hands focus back to the Filters button.
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClose}
      />
      {body}
    </div>,
    document.body,
  );
}

function OptionGroup({ group, sub = false, sheet }: { group: FilterGroup; sub?: boolean; sheet: boolean }) {
  return (
    <fieldset className={cx('min-w-0', sub ? 'mt-2' : undefined)}>
      <legend className={sub ? 'text-xs font-medium text-ink-secondary' : 'text-label font-semibold text-ink'}>{group.label}</legend>
      <Options group={group} sheet={sheet} />
    </fieldset>
  );
}

function Options({ group, sheet }: { group: FilterGroup; sheet: boolean }) {
  // A tick shows at once. The router applies the URL inside a transition, so a checkbox controlled by
  // the URL alone would flip back for a moment (React restores the old value before the transition
  // lands). Each tick is held here until the URL says the same; the URL stays the one source of truth.
  const [ticked, setTicked] = useState<Readonly<Record<string, boolean>>>({});
  const selectedKey = group.selected.join(',');
  useEffect(() => setTicked({}), [selectedKey]);
  return (
    <ul className="mt-1" role="list">
      {group.options.map((option) => {
        const checked = ticked[option.key] ?? group.selected.includes(option.key);
        return (
          <li key={option.key}>
            <label
              className={cx(
                'flex cursor-pointer items-center gap-2 rounded-evidence px-0.5 text-label',
                sheet ? 'min-h-11' : 'min-h-6 [@media(pointer:coarse)]:min-h-11',
                checked ? 'text-ink' : 'text-ink-secondary hover:text-ink',
              )}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => {
                  const next = event.currentTarget.checked;
                  setTicked((was) => ({ ...was, [option.key]: next }));
                  group.onToggle(option.key);
                }}
                data-filter-option={option.key}
                className="h-4 w-4 shrink-0 accent-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-1"
              />
              {option.tone && (
                <span
                  aria-hidden="true"
                  className="h-2.5 w-3 shrink-0 rounded-sm border border-[var(--c-control-border)]"
                  style={{ backgroundColor: markVar(option.tone) }}
                />
              )}
              <span className="min-w-0 flex-1">{option.label}</span>
              <span className="tabular-nums font-semibold text-ink" data-option-count={option.key}>{option.count.toLocaleString()}</span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}
