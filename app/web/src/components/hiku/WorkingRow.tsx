/**
 * The working row (M047 "alive", ruling R70): Hiku's living mark and one moving line, under the newest
 * message from the moment a message is sent until the turn ends (lib/hiku/working.ts decides what it
 * says).
 *
 * It is laid out like a Hiku message (the mark's column, then one line of text the height of a reply's
 * first line), so the reply takes its place without a jump. The whole row is hidden from screen readers:
 * the page says "Hiku is working" once in its own status region, then the reply is read from the log.
 *
 * One timer at a time, set for the next moment something changes (the next word, the next second once
 * the seconds are shown); none while the tab is hidden; all cleared on unmount.
 */
import { useEffect, useMemo, useState } from 'react';
import { HIKU_WORKING_WORDS } from '../../lib/hiku/copy';
import { SLOW_AFTER_MS, STILL_AFTER_MS, nextWordChangeMs, wordIndexAt, wordOrder, workingView, type PlainReason } from '../../lib/hiku/working';
import type { HikuStatus } from '../../lib/hiku/types';
import { HikuMark } from './Avatars';

export function useReducedMotion(): boolean {
  const query = '(prefers-reduced-motion: reduce)';
  const read = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false);
  const [reduced, setReduced] = useState(read);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia(query);
    const onChange = () => setReduced(mql.matches);
    onChange();
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, []);
  return reduced;
}

/** The next moment the row must draw again, after `elapsed` (ms since the wait began). */
function nextTick(elapsed: number, seed: number, words: boolean, reduced: boolean): number {
  const candidates: number[] = [];
  if (words) {
    const next = nextWordChangeMs(elapsed, seed, HIKU_WORKING_WORDS.length, reduced);
    if (next !== null) candidates.push(next);
  }
  // The seconds: shown from STILL_AFTER_MS, then every whole second.
  candidates.push(elapsed < STILL_AFTER_MS ? STILL_AFTER_MS : (Math.floor(elapsed / 1000) + 1) * 1000);
  return Math.min(...candidates);
}

export interface WorkingRowProps {
  /** When this wait began (ms since the epoch): the seconds and the word order follow it. */
  startedAt: number;
  status: HikuStatus | null;
  plain: PlainReason | null;
  stopping: boolean;
  canStop: boolean;
  /** The new chat's row while it is being made: the home view's character shrinks into its mark. */
  transitionName?: string;
}

export function WorkingRow({ startedAt, status, plain, stopping, canStop, transitionName }: WorkingRowProps) {
  const reduced = useReducedMotion();
  const seed = startedAt >>> 0;
  const order = useMemo(() => wordOrder(seed), [seed]);
  const [now, setNow] = useState(() => Date.now());
  const elapsed = Math.max(0, now - startedAt);
  const view = workingView({ status, plain, stopping, canStop, elapsedMs: elapsed });
  const wordsMode = view.mode === 'words';

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (typeof document !== 'undefined' && document.hidden) return;
      const at = Date.now() - startedAt;
      const due = nextTick(Math.max(0, at), seed, wordsMode, reduced);
      timer = setTimeout(() => {
        setNow(Date.now());
      }, Math.max(16, due - at));
    };
    const onVisible = () => {
      if (!document.hidden) setNow(Date.now());
      schedule();
    };
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [now, startedAt, seed, wordsMode, reduced]);

  const index = wordIndexAt(elapsed, seed, order.length, reduced);
  const text = wordsMode ? `${order[index]}…` : view.text;
  const wordKey = wordsMode ? `w${index}` : `${view.mode}:${view.text}`;
  const moving = view.animate && !reduced;

  return (
    <div data-hiku-working="" data-mode={view.mode} data-started-at={startedAt} data-reduced={reduced ? 'true' : 'false'} aria-hidden="true" className="flex gap-3">
      <span className="w-7 shrink-0">
        {/* Worried and still for a halt, a pause, a go-live, a resume or after an error (no bounce). */}
        <HikuMark
          mood={view.mode === 'queued' || view.mode === 'stopping' ? 'idle' : plain === 'serious' || plain === 'after_error' ? 'worried' : 'thinking'}
          animate={moving && plain !== 'serious' && plain !== 'after_error'}
          transitionName={transitionName}
        />
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <span className="hiku-working__line text-sm leading-6 text-ink-secondary">
          <span
            key={wordKey}
            data-hiku-working-text=""
            className="hiku-working__word"
            data-animate={moving ? 'true' : 'false'}
            data-shimmer={moving ? 'true' : 'false'}
          >
            {text}
          </span>
        </span>
        {view.note && (
          <span data-hiku-working-note="" className="block text-label leading-5 text-ink-secondary">
            {view.note}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * The page's one status region for the wait (always mounted, so a change is announced): "Hiku is working"
 * once when a wait begins, the queue line when queued, and once more after about 30 seconds that it is
 * taking longer than usual. Empty when nothing is on its way.
 */
export function WorkingStatus({ wait }: { wait: WorkingRowProps | null }) {
  const startedAt = wait?.startedAt ?? null;
  const [slowFor, setSlowFor] = useState<number | null>(null);
  useEffect(() => {
    if (startedAt === null) return undefined;
    const ms = startedAt + SLOW_AFTER_MS - Date.now();
    if (ms <= 0) {
      setSlowFor(startedAt);
      return undefined;
    }
    const timer = setTimeout(() => setSlowFor(startedAt), ms);
    return () => clearTimeout(timer);
  }, [startedAt]);
  const text = wait ? workingView({ ...wait, elapsedMs: slowFor === wait.startedAt ? SLOW_AFTER_MS : 0 }).spoken : '';
  return (
    <p role="status" aria-live="polite" className="sr-only" data-hiku-working-status="">
      {text}
    </p>
  );
}
