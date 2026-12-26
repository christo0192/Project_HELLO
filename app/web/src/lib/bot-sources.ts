/**
 * Sources (M067): the sums and small rules of the tab, apart from React. What a source would make of the
 * text a bot reads (against the limit), which words its state gets, what changed between two reads, and the
 * one timer that asks again while something is being read.
 */
import { useEffect, useRef } from 'react';
import type { SourcePool, SourceRow, SourceSection, SourceVersionFull } from './bot-sources-types';

/** How often the page asks again while a source is being read. Nothing asks when nothing is being read. */
export const SOURCE_POLL_MS = 5_000;
const SOURCE_POLL_MAX_MS = 60_000;

/** Characters as the database counts them (an emoji or a Devanagari sign is not two). */
export function charCount(text: string | null | undefined): number {
  return Array.from(text ?? '').length;
}

/** What the switched-on sections come to: title and text, as the limit counts them. */
export function sectionsOn(sections: readonly SourceSection[]): { on: number; chars: number } {
  let on = 0;
  let chars = 0;
  for (const s of sections) {
    if (!s.use || s.locked) continue;
    on += 1;
    chars += charCount(s.title) + charCount(s.body);
  }
  return { on, chars };
}

export function isBeingRead(row: Pick<SourceRow, 'read'>): boolean {
  return row.read.state === 'waiting' || row.read.state === 'reading';
}

export type SourceView =
  | 'waiting'
  | 'reading'
  | 'failed'
  | 'needs_review'
  | 'live'
  | 'ready'
  | 'page_changed'
  | 'job_removed'
  | 'archived'
  | 'unknown';

/**
 * The one word a source gets. A live source is "Ready" while the bots may not use sources (ruling S22), and
 * says so when its job is gone, because then no bot reads it.
 */
export function viewOf(row: Pick<SourceRow, 'status' | 'job_removed'>, switchedOn: boolean): SourceView {
  switch (row.status) {
    case 'live':
      if (row.job_removed) return 'job_removed';
      return switchedOn ? 'live' : 'ready';
    case 'page_changed':
      return row.job_removed ? 'job_removed' : 'page_changed';
    case 'waiting':
    case 'reading':
    case 'failed':
    case 'needs_review':
    case 'archived':
      return row.status;
    default:
      return 'unknown';
  }
}

export interface SourceNeed {
  bot: 'christy' | 'lexy';
  job_mapping_id: string | null;
  chars: number;
}

/**
 * The fullest pool if this source's waiting text (`nextChars`) were made live now: its own live text leaves,
 * the waiting text joins. A source for one job counts for that job; one for all jobs counts for every job.
 * A job without a pool of its own reads what all jobs read. The server works this out again on Make live.
 */
export function projectSource(
  pools: readonly SourcePool[],
  source: Pick<SourceRow, 'bot' | 'all_jobs' | 'job_mapping_id' | 'job_removed' | 'archived_at' | 'live'>,
  nextChars: number,
): SourceNeed {
  const bots: Array<'christy' | 'lexy'> = source.bot === 'both' ? ['christy', 'lexy'] : [source.bot];
  const own = source.live && !source.job_removed && !source.archived_at ? source.live.counts.chars : 0;
  let best: SourceNeed | null = null;
  for (const bot of bots) {
    const mine = pools.filter((p) => p.bot === bot);
    const forAll = mine.find((p) => p.job_mapping_id === null)?.chars ?? 0;
    const jobs: Array<string | null> = source.all_jobs
      ? [null, ...mine.filter((p) => p.job_mapping_id !== null).map((p) => p.job_mapping_id)]
      : [source.job_mapping_id];
    for (const job of jobs) {
      const now = mine.find((p) => p.job_mapping_id === job)?.chars ?? forAll;
      const chars = Math.max(0, now - own) + nextChars;
      if (!best || chars > best.chars) best = { bot, job_mapping_id: job, chars };
    }
  }
  return best ?? { bot: 'christy', job_mapping_id: null, chars: nextChars };
}

export function fullestSourcePool(pools: readonly SourcePool[]): SourcePool | null {
  let best: SourcePool | null = null;
  for (const p of pools) if (!best || p.chars > best.chars) best = p;
  return best;
}

/** Titles of the sections a bot can read now that the new text no longer has (same title, counted). */
export function sectionsGone(live: SourceVersionFull, waiting: SourceVersionFull): string[] {
  const left = new Map<string, number>();
  for (const s of waiting.sections) left.set(s.title, (left.get(s.title) ?? 0) + 1);
  const gone: string[] = [];
  for (const s of live.sections) {
    const n = left.get(s.title) ?? 0;
    if (n > 0) left.set(s.title, n - 1);
    else if (s.use) gone.push(s.title);
  }
  return gone;
}

export type ReadNews = 'read' | 'changed' | 'same' | 'failed';

/** What a finished reading brought, or null when no reading of this source finished between the two. */
export function readNews(before: Pick<SourceRow, 'read'> | undefined, after: Pick<SourceRow, 'read' | 'status'>): ReadNews | null {
  if (!before || !isBeingRead(before) || isBeingRead(after) || after.status === 'archived') return null;
  if (after.read.state === 'failed') return 'failed';
  if (after.status === 'needs_review') return 'read';
  if (after.status === 'page_changed') return 'changed';
  return 'same';
}

/**
 * Asks again every 5 seconds while `on`, slower after a failed ask, and not at all otherwise. `tick` says
 * whether the ask worked. A page nobody is looking at (another browser tab) does not ask.
 */
export function usePollWhile(on: boolean, tick: () => Promise<boolean>): void {
  const tickRef = useRef(tick);
  useEffect(() => {
    tickRef.current = tick;
  });
  useEffect(() => {
    if (!on) return undefined;
    let stopped = false;
    let misses = 0;
    let timer: ReturnType<typeof setTimeout>;
    const run = async () => {
      if (!document.hidden) {
        const ok = await tickRef.current().catch(() => false);
        if (stopped) return;
        misses = ok ? 0 : misses + 1;
      }
      timer = setTimeout(() => void run(), Math.min(SOURCE_POLL_MAX_MS, SOURCE_POLL_MS * 2 ** misses));
    };
    timer = setTimeout(() => void run(), SOURCE_POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [on]);
}
