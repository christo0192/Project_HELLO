/**
 * ReviewCallStrip: the call drawn to scale, the one thing on Review that only HELLO has.
 *
 * 24px tall. The candidate's turns stand full height in the voice mark, the interviewer's a third of
 * that in `--ai`, the consent gate is hatched, a line drop runs on a dotted baseline, and every
 * evidence quote is one numbered tick, its box in the family of the rating it cites, so the strip shows
 * where the weak and the strong evidence sit. Its stem stays ink, to read across the voice mark. A tick
 * the host marks quiet steps back to a faint box and a lighter stem, and moves nothing. That stem reads
 * on paper only: across the voice mark and the AI bar it is lost, and the 4px stub above the strip
 * carries its moment (docs/design/logsheet-colour-decision-2026-11-06.md). Any other gap
 * between calls stays bare paper. Candidate and interviewer are told apart by height and by
 * the transcript's speaker labels, not by colour.
 *
 * This is the phone strip. The R1 review page draws its call with `CallStrip.tsx` beside this file,
 * from speakers, phases and moments; a later change can bring the two onto one. Nothing here knows
 * where the numbers came from. `callStripGeometry.ts` holds the arithmetic and its tests.
 *
 * The ticks are real buttons. The picture itself is one `role="img"` with the whole strip in words.
 * Moving the playhead is not animated: a cue is instant.
 *
 * The bar is also the position control, when the host takes `onSeek`: a transparent slider over the
 * bar row only, beside the picture and never around it (a slider's children are presentational), and
 * never over the ticks, which stay buttons in their own row. Press, drag and let go, with a mouse, a pen
 * or a finger: the drag is a preview (`onScrub`, one per frame) and letting go is the one commit, as a
 * press that does not move is. A vertical swipe still scrolls the page. Escape or a lost pointer puts the
 * position back. Within 4 px of a turn's start it lands on the turn. The keys step it: arrows 5 s, Page
 * Up and Page Down 15 s, Home and End to either end, each a commit. Scrubbing starts nothing: the host
 * decides what a commit does to the audio.
 */

import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { cx } from '../design/cx';
import { evidenceNumberClass, type JudgementFamily } from '../design/tones';
import { dropStartSec, layoutTickLabels, positionWords, stripAxis, stripBreaks, timecode } from './callStripGeometry';
import type { StripDrop, StripSegment } from './callStripGeometry';

const STRIP_HEIGHT = 24;
const AI_HEIGHT = 8;
/** A tick's numbered box, and the room it takes on the row above the strip. */
const TICK_BOX = 22;
const FALLBACK_WIDTH = 1000;
const NO_GAPS: readonly StripDrop[] = [];
/** A press this close to a turn's start lands on it. */
const SNAP_PX = 4;
/** A pointer that moves less than this between press and release is a click. */
const CLICK_SLOP_PX = 3;
const ARROW_STEP_SEC = 5;
const PAGE_STEP_SEC = 15;

/** A drag in progress: the pointer it follows, where it was pressed, and where it is now. */
interface Drag {
  pointerId: number;
  startX: number;
  sec: number;
  /** It has gone further than a click would. */
  moved: boolean;
  frame: number | null;
}

export interface ReviewCallStripTick {
  number: number;
  sec: number;
  /** The tick's accessible name: "Evidence 3: turn 12 at 02:20, Objection handling". */
  label: string;
  /** The family of the rating it cites. A metric with no score has none, and stays ink. */
  family?: JudgementFamily | null;
  /** It steps back: a faint edge and a lighter line. A pressed tick never does. */
  quiet?: boolean;
}

/** Words printed above the strip at a moment: the consent span, the line drop. */
export interface ReviewCallStripNote {
  sec: number;
  text: string;
}

export interface ReviewCallStripProps {
  segments: readonly StripSegment[];
  endSec: number;
  drops?: readonly StripDrop[];
  /** Gaps before a later call that no drop explains: bare paper, cut like a drop only when too long. */
  gaps?: readonly StripDrop[];
  ticks?: readonly ReviewCallStripTick[];
  notes?: readonly ReviewCallStripNote[];
  /** Where the playhead sits; null draws none. */
  positionSec?: number | null;
  /** The tick that is cued. */
  activeTick?: number | null;
  onTick?: (number: number) => void;
  /** The whole strip in words: length, share, consent time, drops and quote count. */
  alternative: string;
  /** A position was chosen on the bar: a press, the end of a drag, or a key. Absent: the bar is a picture only. */
  onSeek?: (sec: number) => void;
  /** The position while a drag is under way; null when the drag was given up and the position goes back. */
  onScrub?: (sec: number | null) => void;
  /** The end is an estimate, so the slider says "of about". */
  aboutEnd?: boolean;
  className?: string;
}

export function ReviewCallStrip({
  segments,
  endSec,
  drops = NO_GAPS,
  gaps = NO_GAPS,
  ticks = [],
  notes = [],
  positionSec = null,
  activeTick = null,
  onTick,
  alternative,
  onSeek,
  onScrub,
  aboutEnd = false,
  className,
}: ReviewCallStripProps) {
  const hatchId = `hatch-${useId().replace(/:/g, '')}`;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(FALLBACK_WIDTH);

  // Boxes are laid out in px, so they follow the strip's own width. A layout effect, or the first
  // paint would draw them for the wrong width and jump.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      if (root.clientWidth > 0) setWidth(root.clientWidth);
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  const axis = useMemo(
    () => stripAxis(endSec, stripBreaks([...drops, ...gaps], segments)),
    [endSec, drops, gaps, segments],
  );
  const { percent } = axis;
  const ordered = useMemo(() => [...ticks].sort((a, b) => a.sec - b.sec || a.number - b.number), [ticks]);
  const labels = useMemo(
    () => layoutTickLabels(ordered.map((tick) => (percent(tick.sec) / 100) * width), width, TICK_BOX),
    [ordered, percent, width],
  );
  const stepsBack = (tick: ReviewCallStripTick) => tick.quiet === true && tick.number !== activeTick;

  const barRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState(false);
  const turnStarts = useMemo(() => segments.map((segment) => segment.startSec), [segments]);
  const position = Math.min(endSec, Math.max(0, positionSec ?? 0));

  /** The moment under a pointer, landing on a turn's start within a few pixels of it. */
  const secAtPointer = (clientX: number): number => {
    const box = barRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || endSec <= 0) return position;
    const x = Math.min(box.width, Math.max(0, clientX - box.left));
    const near = turnStarts.find((start) => Math.abs((percent(start) / 100) * box.width - x) <= SNAP_PX);
    return near ?? axis.secAt((x / box.width) * 100);
  };

  const endDrag = (drag: Drag) => {
    if (drag.frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(drag.frame);
    dragRef.current = null;
    setDragging(false);
  };

  /** One preview a frame, however fast the pointer reports. */
  const preview = (drag: Drag) => {
    if (typeof requestAnimationFrame !== 'function') {
      onScrub?.(drag.sec);
      return;
    }
    if (drag.frame !== null) return;
    drag.frame = requestAnimationFrame(() => {
      drag.frame = null;
      if (dragRef.current === drag) onScrub?.(drag.sec);
    });
  };

  const giveUp = () => {
    const drag = dragRef.current;
    if (!drag) return;
    endDrag(drag);
    onScrub?.(null);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // No text selection and no drag image: the bar is being moved.
    event.preventDefault();
    const bar = event.currentTarget;
    bar.focus({ preventScroll: true });
    bar.setPointerCapture?.(event.pointerId);
    const sec = secAtPointer(event.clientX);
    const drag: Drag = { pointerId: event.pointerId, startX: event.clientX, sec, moved: false, frame: null };
    dragRef.current = drag;
    setDragging(true);
    onScrub?.(sec);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.moved && Math.abs(event.clientX - drag.startX) < CLICK_SLOP_PX) return;
    drag.moved = true;
    drag.sec = secAtPointer(event.clientX);
    preview(drag);
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const sec = drag.moved || Math.abs(event.clientX - drag.startX) >= CLICK_SLOP_PX ? secAtPointer(event.clientX) : drag.sec;
    endDrag(drag);
    onSeek?.(sec);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      if (!dragRef.current) return;
      event.preventDefault();
      giveUp();
      return;
    }
    const steps: Record<string, number> = {
      ArrowRight: position + ARROW_STEP_SEC,
      ArrowUp: position + ARROW_STEP_SEC,
      ArrowLeft: position - ARROW_STEP_SEC,
      ArrowDown: position - ARROW_STEP_SEC,
      PageUp: position + PAGE_STEP_SEC,
      PageDown: position - PAGE_STEP_SEC,
      Home: 0,
      End: endSec,
    };
    const target = steps[event.key];
    if (target === undefined) return;
    event.preventDefault();
    if (dragRef.current) giveUp();
    onSeek?.(Math.min(endSec, Math.max(0, target)));
  };

  return (
    <div ref={rootRef} data-call-strip="" className={cx('relative', className)}>
      {/* The row above the strip: words at a moment, then the numbered boxes. */}
      <div className="relative h-[1.375rem]">
        {notes.map((note) => (
          <span
            key={`${note.sec}-${note.text}`}
            className="absolute top-0.5 whitespace-nowrap text-meta text-ink-tertiary"
            style={{ left: `${percent(note.sec)}%` }}
          >
            {note.text}
          </span>
        ))}
        {ordered.map((tick, index) => {
          const pressed = tick.number === activeTick;
          return (
            <button
              key={tick.number}
              type="button"
              data-strip-tick={tick.number}
              data-tick-quiet={stepsBack(tick) ? '' : undefined}
              onClick={() => onTick?.(tick.number)}
              aria-pressed={pressed}
              aria-label={tick.label}
              className={cx(
                'absolute top-0 flex h-[1.125rem] min-w-[1.125rem] -translate-x-1/2 items-center justify-center rounded-evidence border px-0.5 font-mono text-meta leading-none transition-colors duration-hover ease-out',
                evidenceNumberClass(tick.family ?? null, pressed, stepsBack(tick)),
                !pressed && 'hover:bg-field',
              )}
              style={{ left: `${labels[index]}px` }}
            >
              {tick.number}
            </button>
          );
        })}
      </div>

      <div ref={barRef} className="chart-paper relative h-6">
        <svg role="img" aria-label={alternative} className="block h-6 w-full overflow-visible">
          <defs>
            <pattern id={hatchId} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="4" height="4" fill="var(--paper)" />
              <line x1="0" y1="0" x2="0" y2="4" stroke="var(--ink-3)" strokeWidth="1" />
            </pattern>
          </defs>
          {segments.map((segment) => {
            const start = percent(segment.startSec);
            const span = Math.max(percent(segment.endSec) - start, 0.1);
            const thin = segment.kind === 'ai';
            return (
              <rect
                key={`${segment.kind}-${segment.startSec}`}
                data-strip-segment={segment.kind}
                x={`${start}%`}
                y={thin ? (STRIP_HEIGHT - AI_HEIGHT) / 2 : 0}
                width={`${span}%`}
                height={thin ? AI_HEIGHT : STRIP_HEIGHT}
                fill={
                  segment.kind === 'candidate'
                    ? 'var(--voice-mark)'
                    : segment.kind === 'ai'
                      ? 'var(--ai)'
                      : `url(#${hatchId})`
                }
              />
            );
          })}
          {drops.map((drop) => (
            <line
              key={drop.toSec}
              data-strip-drop=""
              x1={`${percent(dropStartSec(drop, segments))}%`}
              x2={`${percent(drop.toSec)}%`}
              y1={STRIP_HEIGHT / 2}
              y2={STRIP_HEIGHT / 2}
              stroke="var(--ink-3)"
              strokeWidth="1.5"
              strokeDasharray="1.5 3"
              strokeLinecap="round"
            />
          ))}
        </svg>
        {/* A gap too long to draw to scale: the baseline is cut, and the alternative gives its length. */}
        {axis.breakCentres.map((centre) => (
          <span
            key={centre}
            aria-hidden="true"
            data-strip-break=""
            className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 bg-paper px-0.5 font-mono text-meta leading-none text-ink-secondary"
            style={{ left: `${centre}%` }}
          >
            {'//'}
          </span>
        ))}
        {ordered.map((tick) => (
          <span
            key={tick.number}
            aria-hidden="true"
            data-tick-stem={tick.number}
            className={cx('pointer-events-none absolute -top-1 bottom-0 w-px', stepsBack(tick) ? 'bg-control' : 'bg-ink')}
            style={{ left: `${percent(tick.sec)}%` }}
          />
        ))}
        {/* What is still to play reads lighter, as SoundCloud shows it: paper laid over the bar from the
            playhead on, so the voice, the AI bars, the consent hatch and the stems all step back alike. The
            numbered boxes above keep their strength. */}
        {positionSec !== null && position < endSec && (
          <span
            aria-hidden="true"
            data-strip-unplayed=""
            className="pointer-events-none absolute -top-1 bottom-0 right-0 bg-paper opacity-60"
            style={{ left: `${percent(position)}%` }}
          />
        )}
        {positionSec !== null && (
          <span
            aria-hidden="true"
            data-playhead=""
            className="pointer-events-none absolute -bottom-1 -top-1 w-0.5 -translate-x-px bg-ink"
            style={{ left: `${percent(positionSec)}%` }}
          >
            {/* The grip says the line can be taken. The slider over the bar is the control. */}
            {onSeek && (
              <span data-playhead-grip="" className="absolute -top-1 left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-full bg-ink" />
            )}
          </span>
        )}
        {onSeek && (
          <div
            role="slider"
            tabIndex={0}
            aria-label="Position in the recording"
            aria-valuemin={0}
            aria-valuemax={Math.floor(endSec)}
            aria-valuenow={Math.floor(position)}
            aria-valuetext={positionWords(position, endSec, aboutEnd)}
            data-strip-slider=""
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={giveUp}
            onLostPointerCapture={giveUp}
            onKeyDown={onKeyDown}
            className={cx(
              'absolute inset-0 touch-pan-y select-none rounded-evidence focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]',
              dragging ? 'cursor-grabbing' : 'cursor-pointer',
            )}
          />
        )}
      </div>

      <div aria-hidden="true" className="relative mt-1.5 h-4 font-mono text-meta text-ink-tertiary">
        {axis.marks.map((sec, index) => (
          <span
            key={sec}
            className={cx('absolute top-0', index > 0 && '-translate-x-1/2')}
            style={{ left: `${percent(sec)}%` }}
          >
            {timecode(sec)}
          </span>
        ))}
      </div>
    </div>
  );
}

export interface ReviewCallStripLegendProps {
  candidateName: string;
  /** "≈4:47 · ≈75% of talk". */
  candidateTalk?: string | null;
  aiName: string;
  /** "≈1:35". */
  aiTalk?: string | null;
  className?: string;
}

/** What each mark means. The strip's text alternative says the same, so this is hidden from AT. */
export function ReviewCallStripLegend({ candidateName, candidateTalk, aiName, aiTalk, className }: ReviewCallStripLegendProps) {
  return (
    <ul aria-hidden="true" className={cx('flex flex-wrap items-center gap-x-4 gap-y-1 text-meta text-ink-secondary', className)}>
      <li className="flex items-center gap-1.5 whitespace-nowrap">
        <svg width="14" height="12" className="chart-paper block">
          <rect width="14" height="12" fill="var(--voice-mark)" />
        </svg>
        <span className="font-medium text-ink">{candidateName}</span>
        {candidateTalk}
      </li>
      <li className="flex items-center gap-1.5 whitespace-nowrap">
        <svg width="14" height="12" className="chart-paper block">
          <rect y="4" width="14" height="4" fill="var(--ai)" />
        </svg>
        {aiName}
        {aiTalk ? ` ${aiTalk}` : ''}
      </li>
      <li className="flex items-center gap-1.5 whitespace-nowrap">
        <svg width="14" height="12" className="chart-paper block">
          {[-3, 1, 5, 9, 13].map((x) => (
            <line key={x} x1={x} y1="12" x2={x + 12} y2="0" stroke="var(--ink-3)" />
          ))}
        </svg>
        Consent
      </li>
      <li className="flex items-center gap-1.5 whitespace-nowrap">
        <span className="flex h-3.5 w-3.5 items-center justify-center rounded-evidence border border-ink font-mono text-meta leading-none text-ink">
          1
        </span>
        Evidence quote
      </li>
    </ul>
  );
}
