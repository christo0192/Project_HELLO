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
 * THE PANEL. "Status" on the left: the eight candidate groups of the colour bar (owner, 2026-12-16), the
 * same names and counts, and under them Disconnected's sub-statuses; "AI recommendation", "Intake" and
 * "Resume" on the right. Every option is a real checkbox with its colour square, its label word for word
 * and its count. A fieldset with a legend names each group.
 *
 * WHERE IT IS. On a wide screen the panel is `absolute` under the toolbar row, inside the page. Its
 * left edge is the button's `offsetLeft`, held inside the row (element pixels of the same box). Its
 * height is capped from where it really starts: what is left of the window below its top edge, so Done
 * and Clear all are always on screen. The page is NOT scroll-locked for it (it sits in the page; a lock
 * would strand its lower part below the window and shift the page sideways where scrollbars take room),
 * so it is re-measured as the page scrolls or the window resizes. Opened with less than MIN_ROOM left
 * below it, the page scrolls the Filters button to the top of the window first, and it never goes
 * below MIN_ROOM. Below 640px it is a bottom sheet, portalled
 * to `<body>` so no ancestor can clip it, and that one does lock the page behind its backdrop. Crossing
 * 640px while open closes it, rather than leave a sheet on a wide screen or a popover on a phone.
 *
 * THE POP-UP CONTRACT is `useModal`'s (the app's Dialog and SlideOver): focus moves into the panel on
 * open and back to the button on close, Escape closes, Tab stays inside. An outside press closes it too.
 *
 * NAMES. A checkbox is named by its label alone ("Screened"); its count is its description
 * ("7 candidates"), so a screen reader says the word the recruiter sees first and the number after.
 *
 * RUBRIC (0183, owner-approved picture "Variant A, pick a job first", 2026-12-11). Directly under AI
 * recommendation: with a job whose agent has a rubric, the agent's name, "rating out of 4" and one
 * labelled group per metric (its name and weight) with four ticks, Poor, Average, Good and Excellent,
 * each with its count, then "Of N with a rubric on this job." and, when some candidates were rated on an
 * earlier version of the rubric, how many. A tick is named "<metric>: <rating>". Otherwise one quiet
 * line saying why there is nothing to tick: no job chosen, a job whose agent has no rubric, or ratings
 * that cannot be read right now. Not drawn at all when the page has no job filter.
 *
 * TA SCREENING (0198). Inside "AI recommendation", under its options: an indented sub-group "TA
 * screening (Christy)" with TA accepted, TA rejected and TA pending, each with its count over the
 * ticked recommendations (all three when none is ticked). Under it, on its own line and on the same
 * base as those counts, "M not tracked in Ashby" when M > 0. The "Of N with a recommendation." line
 * stays as it was. Not drawn while the rows carry no TA decision.
 *
 * REVIEW PRIORITY (0244, M058). Directly below "TA pending" inside the TA sub-group, indented one step
 * more: a small "Review priority" group with High, Medium and Low (offered without a number), and one line
 * saying what it is. Drawn while the rows carry the priority, or while one is ticked (so a tick can always be
 * taken off); a tick that cannot be applied right now says so on its own line. No new row on the page.
 *
 * LEAD TYPE (0218). At the top of the right column: All leads, Warm · Hello Christy and Cold · New Lead,
 * radio buttons (one at a time) with their counts: the same choice as the control above the colour bar.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../design/cx';
import { markVar, type MarkTone } from '../design/tones';
import { useModal } from '../design/useModal';
import { drawnScale } from '../../lib/drawn-scale';
import { PipelineBar } from './PipelineBar';
import { RUBRIC_LEVELS, RUBRIC_NOTES, type RubricLevel, type RubricNote } from './rubricFilter';
import { TA_PRIORITY_FILTER_HINT, TA_PRIORITY_UNAVAILABLE_NOTE } from './candidateFilters';

export interface FilterOption {
  key: string;
  label: string;
  /** Null: the count could not be read (the option is offered without a number). */
  count: number | null;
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
  /** One choice at a time (radio buttons), as the Lead type (0218). */
  exclusive?: boolean;
}

/** One metric of the Rubric group. */
export interface RubricGroupMetric {
  key: string;
  name: string;
  /** "25%". */
  weight: string;
  /** Candidates per rating, Poor .. Excellent. */
  counts: readonly number[];
  selected: readonly RubricLevel[];
}

export type RubricGroupProps =
  | { kind: 'note'; note: RubricNote }
  | {
      kind: 'metrics';
      /** The chosen job's agent name. */
      agent: string;
      metrics: readonly RubricGroupMetric[];
      /** Candidates on the job with a rubric from its agent. */
      scoredTotal: number;
      /** Candidates on the job with a rating, on a shown metric, under an earlier definition (not counted). */
      earlierTotal: number;
      onToggle: (key: string, level: RubricLevel) => void;
    };

export interface CandidateFiltersPanelProps {
  /**
   * "Status": the eight candidate groups, and Disconnected's sub-statuses nested under them (null: none
   * to offer).
   */
  status: { group: FilterGroup; subs: FilterGroup | null };
  /** "AI recommendation". */
  recommendation: FilterGroup;
  /** Candidates with a recommendation: the bar's total and the line under the options. */
  assessedTotal: number;
  /**
   * "TA screening (Christy)" (0198), nested in AI recommendation, and how many with a ticked (or any)
   * recommendation are not tracked in Ashby. Null or absent: not drawn.
   */
  ta?: { group: FilterGroup; untracked: number } | null;
  /**
   * "Review priority" (0244), nested under "TA pending" in the TA sub-group. `unavailable`: a tick in the
   * address that cannot be applied right now. Null or absent: not drawn.
   */
  taPriority?: { group: FilterGroup; unavailable: boolean } | null;
  /** "Lead type" (0218): All leads, warm or cold, one at a time; null or absent: not drawn. */
  lead?: FilterGroup | null;
  /** "Intake" and "Resume", when the loaded rows carry them. */
  intake: FilterGroup | null;
  resume: FilterGroup | null;
  /** "Rubric" (0183), under AI recommendation; null or absent: not drawn. */
  rubric?: RubricGroupProps | null;
  /** How many choices the panel holds, for the bubble. */
  activeCount: number;
  /** Clears what the panel holds. */
  onClearAll: () => void;
  /**
   * A new value on every committed navigation (the router's location object). A tick shown ahead of the
   * URL is let go then, whether the URL took it or Back took it away.
   */
  syncToken?: unknown;
}

const SHEET_QUERY = '(max-width: 639.98px)';

/** The least height the popover gets, in element pixels; with less room below it the page scrolls it up. */
export const MIN_ROOM = 200;
/** The tallest it gets (36rem), in element pixels. */
const MAX_HEIGHT = 576;
/** Air kept between its bottom edge and the window's. */
const GAP = 16;

function sheetQuery(): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(SHEET_QUERY) : null;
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
  const close = useCallback(() => setOpen(false), []);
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
          'inline-flex min-h-9 w-full items-center justify-center gap-2 rounded-control border border-[var(--c-control-border)] bg-[var(--c-surface)] px-3 text-label font-medium text-[var(--c-ink)] min-[1280px]:w-auto',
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
      {open && <FiltersPanel {...props} id={panelId} buttonRef={buttonRef} rowRef={rowRef} onClose={close} />}
    </>
  );
}

function FiltersPanel({
  id,
  status,
  recommendation,
  assessedTotal,
  ta,
  taPriority,
  lead,
  intake,
  resume,
  rubric,
  onClearAll,
  onClose,
  buttonRef,
  rowRef,
  syncToken,
}: CandidateFiltersPanelProps & {
  id: string;
  onClose: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
  rowRef: RefObject<HTMLElement | null>;
}) {
  // Decided at open. Crossing the breakpoint while open closes the panel (below).
  const [sheet] = useState(() => sheetQuery()?.matches ?? false);
  const titleId = useId();
  // The sheet covers the page and locks it; the popover sits in it and leaves it scrollable.
  const panelRef = useModal({ open: true, onClose, returnFocusRef: buttonRef, lockScroll: sheet });

  // Popover: left edge and height, measured now and again on any scroll or resize. Written straight to
  // the element: they follow the page, not React state, and a re-render must not reset them.
  useLayoutEffect(() => {
    if (sheet) return;
    const place = (first: boolean) => {
      const button = buttonRef.current;
      const row = rowRef.current;
      const panel = panelRef.current;
      if (!button || !row || !panel) return;
      panel.style.left = `${Math.max(0, Math.min(button.offsetLeft, row.clientWidth - panel.offsetWidth))}px`;
      // Screen pixels below its top edge, turned into the element pixels `max-height` is written in
      // (the shell may be drawn at 80%: `drawnScale`).
      const roomNow = () => (window.innerHeight - panel.getBoundingClientRect().top - GAP) / drawnScale(panel);
      let room = roomNow();
      if (first && room < MIN_ROOM && typeof button.scrollIntoView === 'function') {
        // Opened low on the page (Pipeline by role open, a short window): bring the Filters button to
        // the top of the window, so the panel has the window's height instead of a sliver of it.
        button.scrollIntoView({ block: 'start' });
        room = roomNow();
      }
      panel.style.maxHeight = `${Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_ROOM, room)))}px`;
    };
    place(true);
    const again = () => place(false);
    window.addEventListener('resize', again);
    // Capture: the page scrolls on an element, not the window, and scroll events do not bubble.
    document.addEventListener('scroll', again, { capture: true, passive: true });
    return () => {
      window.removeEventListener('resize', again);
      document.removeEventListener('scroll', again, { capture: true });
    };
  }, [sheet, buttonRef, rowRef, panelRef]);

  // Crossing 640px while open closes it: the other shape is a different control.
  useEffect(() => {
    const query = sheetQuery();
    if (!query) return;
    const onChange = () => {
      if (query.matches !== sheet) onClose();
    };
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, [sheet, onClose]);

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
          : 'absolute left-0 top-full z-30 mt-2 w-[min(41rem,100%)] max-h-[36rem]',
      )}
      style={sheet ? { margin: 0 } : undefined}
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

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3" data-filters-scroll="">
        <div className={cx('grid gap-x-6 gap-y-4', sheet ? 'grid-cols-1' : 'grid-cols-2')}>
          <fieldset className={cx('min-w-0', !sheet && 'border-r border-rule pr-6')}>
            <legend className="text-label font-semibold text-ink">{status.group.label}</legend>
            <Options group={status.group} sheet={sheet} syncToken={syncToken} />
            {status.subs && (
              <div className="ml-6" data-sub-status-group="">
                <OptionGroup group={status.subs} sub sheet={sheet} syncToken={syncToken} />
                {status.subs.options.length === 0 && <p className="mt-1 text-xs text-ink-secondary">Nobody is disconnected here.</p>}
              </div>
            )}
          </fieldset>
          <div className="min-w-0 space-y-4">
            {lead && <OptionGroup group={lead} sheet={sheet} syncToken={syncToken} />}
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
                  value: option.count ?? 0,
                  tone: option.tone ?? 'neutral',
                }))}
              />
              <Options group={recommendation} sheet={sheet} syncToken={syncToken} />
              {ta && (
                <div className="ml-6" data-ta-group="">
                  <OptionGroup group={ta.group} sub sheet={sheet} syncToken={syncToken}>
                    {/* 0244: inside the TA group, directly below "TA pending", its last option. */}
                    {taPriority && <TaPriorityGroup priority={taPriority} sheet={sheet} syncToken={syncToken} />}
                  </OptionGroup>
                  {/* Same base as the three TA counts above (the ticked recommendations), on its own line. */}
                  {ta.untracked > 0 && (
                    <p data-ta-untracked="" className="mt-1 text-xs text-ink-secondary">
                      {ta.untracked.toLocaleString()} not tracked in Ashby
                    </p>
                  )}
                </div>
              )}
              {/* A tick kept in the address while the TA group cannot be drawn: still reachable, to take it off. */}
              {!ta && taPriority && <TaPriorityGroup priority={taPriority} sheet={sheet} syncToken={syncToken} />}
              {assessedTotal > 0 && (
                <p className="mt-1 text-xs text-ink-secondary">
                  Of {assessedTotal.toLocaleString()} with a recommendation.
                </p>
              )}
            </fieldset>
            {rubric && <RubricGroup group={rubric} sheet={sheet} syncToken={syncToken} />}
            {intake && <OptionGroup group={intake} sheet={sheet} syncToken={syncToken} />}
            {resume && <OptionGroup group={resume} sheet={sheet} syncToken={syncToken} />}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-rule px-4 py-2.5">
        <button
          type="button"
          onClick={onClearAll}
          aria-label="Clear all filters in this panel"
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

function OptionGroup({
  group,
  sub = false,
  sheet,
  syncToken,
  children,
}: {
  group: FilterGroup;
  sub?: boolean;
  sheet: boolean;
  syncToken?: unknown;
  /** Drawn inside the group, after its options (0244: the Review priority group under "TA pending"). */
  children?: ReactNode;
}) {
  return (
    <fieldset className={cx('min-w-0', sub ? 'mt-2' : undefined)}>
      <legend className={sub ? 'text-xs font-medium text-ink-secondary' : 'text-label font-semibold text-ink'}>{group.label}</legend>
      <Options group={group} sheet={sheet} syncToken={syncToken} />
      {children}
    </fieldset>
  );
}

/** The Review priority group (0244): its options, the one-line hint, and the not-applied line when it applies. */
function TaPriorityGroup({
  priority,
  sheet,
  syncToken,
}: {
  priority: { group: FilterGroup; unavailable: boolean };
  sheet: boolean;
  syncToken?: unknown;
}) {
  return (
    <div className="ml-6" data-ta-priority-group="">
      <OptionGroup group={priority.group} sub sheet={sheet} syncToken={syncToken} />
      <p data-ta-priority-hint="" className="mt-1 text-xs text-ink-secondary">
        {TA_PRIORITY_FILTER_HINT}
      </p>
      {priority.unavailable && (
        <p data-ta-priority-unavailable="" className="mt-1 text-xs text-ink-secondary">
          {TA_PRIORITY_UNAVAILABLE_NOTE}
        </p>
      )}
    </div>
  );
}

/**
 * The options to draw: the ones offered now, plus any offered earlier while this panel has been open.
 * Unticking a phone outcome at zero stops it being offered, and its row (with focus on it) would vanish
 * under the recruiter's hand; it stays, at its place, until the panel closes.
 */
function useStickyOptions(options: readonly FilterOption[]): readonly FilterOption[] {
  const seen = useRef<readonly FilterOption[]>([]);
  const now = new Map(options.map((option) => [option.key, option]));
  const merged = [...options];
  seen.current.forEach((old, index) => {
    if (now.has(old.key)) return;
    // After the nearest earlier option still drawn, else first.
    let at = 0;
    for (let i = index - 1; i >= 0; i -= 1) {
      const found = merged.findIndex((option) => option.key === seen.current[i]!.key);
      if (found !== -1) {
        at = found + 1;
        break;
      }
    }
    merged.splice(at, 0, { ...old, count: 0 });
  });
  useLayoutEffect(() => {
    seen.current = merged;
  });
  return merged;
}

function Options({ group, sheet, syncToken }: { group: FilterGroup; sheet: boolean; syncToken?: unknown }) {
  // A tick shows at once. The router applies the URL inside a transition, so a checkbox controlled by
  // the URL alone would flip back for a moment (React restores the old value before the transition
  // lands). Each tick is held here until the next URL is committed, whichever it is: the one asked for,
  // or the one Back went to. The URL stays the one source of truth.
  const [ticked, setTicked] = useState<Readonly<Record<string, boolean>>>({});
  const selectedKey = group.selected.join(',');
  useEffect(() => setTicked({}), [selectedKey, syncToken]);
  const options = useStickyOptions(group.options);
  const baseId = useId();
  return (
    <ul className="mt-1" role="list">
      {options.map((option) => {
        // One choice at a time: a pick shown ahead of the URL unpicks the others too.
        const held = group.exclusive && Object.keys(ticked).length > 0;
        const checked = held ? ticked[option.key] === true : ticked[option.key] ?? group.selected.includes(option.key);
        const descId = `${baseId}-${option.key}`;
        return (
          <li key={option.key}>
            <label
              data-option-row={option.key}
              className={cx(
                'flex cursor-pointer items-center gap-2 rounded-evidence px-0.5 text-label',
                sheet ? 'min-h-11' : 'min-h-6 [@media(pointer:coarse)]:min-h-11',
                checked ? 'text-ink' : 'text-ink-secondary hover:text-ink',
              )}
            >
              <input
                type={group.exclusive ? 'radio' : 'checkbox'}
                name={group.exclusive ? baseId : undefined}
                checked={checked}
                aria-describedby={option.count === null ? undefined : descId}
                onChange={(event) => {
                  const next = event.currentTarget.checked;
                  setTicked((was) => (group.exclusive ? { [option.key]: true } : { ...was, [option.key]: next }));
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
              {option.count !== null && (
                <span aria-hidden="true" className="tabular-nums font-semibold text-ink" data-option-count={option.key}>
                  {option.count.toLocaleString()}
                </span>
              )}
            </label>
            {option.count !== null && (
              <span id={descId} hidden>
                {option.count.toLocaleString()} {option.count === 1 ? 'candidate' : 'candidates'}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The Rubric group (0183). Ticks are held like the other options' (see `Options`) until the next URL is
 * committed, so a tick shows at once while the router catches up.
 */
function RubricGroup({ group, sheet, syncToken }: { group: RubricGroupProps; sheet: boolean; syncToken?: unknown }) {
  const [ticked, setTicked] = useState<Readonly<Record<string, boolean>>>({});
  const selectedKey = group.kind === 'metrics' ? group.metrics.map((m) => `${m.key}:${m.selected.join('.')}`).join(';') : group.note;
  useEffect(() => setTicked({}), [selectedKey, syncToken]);
  const baseId = useId();
  return (
    <fieldset className="min-w-0" data-rubric-group="">
      <legend className="text-label font-semibold text-ink">Rubric</legend>
      {group.kind === 'note' ? (
        <p className="mt-1 text-xs text-ink-secondary" data-rubric-note={group.note}>
          {RUBRIC_NOTES[group.note]}
        </p>
      ) : (
        <>
          <p className="mt-0.5 text-xs text-ink-secondary">{group.agent} · rating out of 4</p>
          {group.metrics.map((metric, index) => {
            const headingId = `${baseId}-m${index}`;
            return (
              <div key={metric.key} role="group" aria-labelledby={headingId} className="mt-2" data-rubric-metric={metric.key}>
                <div className="flex items-baseline justify-between gap-2 text-xs font-medium text-ink-secondary">
                  <span id={headingId} className="min-w-0">{metric.name}</span>
                  <span className="shrink-0 tabular-nums">{metric.weight}</span>
                </div>
                <ul role="list" className="mt-px grid grid-cols-[repeat(4,auto)] justify-between gap-x-1.5">
                  {RUBRIC_LEVELS.map(({ level, label }) => {
                    const id = `${metric.key}:${level}`;
                    const checked = ticked[id] ?? metric.selected.includes(level);
                    const count = metric.counts[level - 1] ?? 0;
                    const descId = `${baseId}-m${index}-l${level}`;
                    return (
                      <li key={level}>
                        <label
                          className={cx(
                            'flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-evidence text-xs',
                            sheet ? 'min-h-11' : 'min-h-6 [@media(pointer:coarse)]:min-h-11',
                            checked ? 'text-ink' : 'text-ink-secondary hover:text-ink',
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            aria-label={`${metric.name}: ${label}`}
                            aria-describedby={descId}
                            onChange={(event) => {
                              const next = event.currentTarget.checked;
                              setTicked((was) => ({ ...was, [id]: next }));
                              group.onToggle(metric.key, level);
                            }}
                            data-rubric-option={id}
                            className="h-3.5 w-3.5 shrink-0 accent-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] focus-visible:ring-offset-1"
                          />
                          <span aria-hidden="true">{label}</span>
                          <span aria-hidden="true" className="tabular-nums font-semibold text-ink" data-rubric-count={id}>
                            {count.toLocaleString()}
                          </span>
                        </label>
                        <span id={descId} hidden>
                          {count.toLocaleString()} {count === 1 ? 'candidate' : 'candidates'}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
          <p className="mt-2 text-xs text-ink-secondary">Of {group.scoredTotal.toLocaleString()} with a rubric on this job.</p>
          {group.earlierTotal > 0 && (
            <p className="mt-1 text-xs text-ink-secondary" data-rubric-earlier="">
              {group.earlierTotal.toLocaleString()} rated on an earlier version of this rubric are not counted.
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}
