/**
 * Bot knowledge (M057): how much live knowledge reaches one bot for one job, against the per-turn cap
 * (40 items, 8,000 characters). Amber from 80 percent, red at the cap, always with words (colour is
 * never the only signal). With "All" bots or "All jobs" it shows the fullest pool.
 */
import { BOT_LABELS, COPY, figure } from './botKnowledgeCopy';
import { cx } from '../design';
import { fullestPool, meterLevel, poolOf, poolShare, type MeterLevel } from '../../lib/bot-knowledge';
import type { KnowledgeLimits, KnowledgePool } from '../../lib/bot-knowledge-types';

export interface KnowledgeMeterProps {
  pools: readonly KnowledgePool[];
  limits: Pick<KnowledgeLimits, 'max_items' | 'max_chars'>;
  bot: 'all' | 'christy' | 'lexy';
  job: string | null;
  jobName: (id: string | null) => string;
  id?: string;
}

const FILL: Record<MeterLevel, string> = {
  ok: 'bg-ink-secondary',
  warn: 'bg-warning',
  full: 'bg-error',
};

const WORDS: Record<MeterLevel, string | null> = {
  ok: null,
  warn: 'Nearly full.',
  full: COPY.meterFull,
};

export function poolLine(pool: KnowledgePool, limits: Pick<KnowledgeLimits, 'max_items' | 'max_chars'>, jobName: (id: string | null) => string): string {
  return `${BOT_LABELS[pool.bot]}, ${jobName(pool.job_mapping_id)}: ${figure(pool.items)} of ${figure(limits.max_items)} items, ${figure(pool.chars)} of ${figure(limits.max_chars)} characters`;
}

export function KnowledgeMeter({ pools, limits, bot, job, jobName, id = 'bk-meter' }: KnowledgeMeterProps) {
  const exact = bot !== 'all' && job !== null;
  let pool: KnowledgePool | null;
  if (exact) {
    pool = poolOf(pools, bot, job);
  } else {
    const candidates = pools.filter(
      (p) => (bot === 'all' || p.bot === bot) && (job === null || p.job_mapping_id === job),
    );
    pool = fullestPool(candidates, limits.max_items, limits.max_chars);
  }
  const level = pool ? meterLevel(pool.items, pool.chars, limits.max_items, limits.max_chars) : 'ok';
  const share = pool ? poolShare(pool, limits.max_items, limits.max_chars) : 0;
  const pct = Math.min(100, Math.round(share * 100));
  const line = pool
    ? `${exact ? '' : 'Fullest: '}${poolLine(pool, limits, jobName)}`
    : `Nothing is live yet: 0 of ${figure(limits.max_items)} items, 0 of ${figure(limits.max_chars)} characters`;
  const words = WORDS[level];
  const labelId = `${id}-label`;

  return (
    <div className="min-w-0 space-y-1.5" data-level={level}>
      <p id={labelId} className="break-words text-label text-ink [overflow-wrap:anywhere]">
        {line}
      </p>
      <div
        role="meter"
        aria-labelledby={labelId}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={`${pct} percent full${words ? `. ${words}` : ''}`}
        className="h-2 w-full overflow-hidden rounded-full bg-[var(--c-border-light)]"
      >
        <div className={cx('h-full rounded-full', FILL[level])} style={{ width: `${pct}%` }} />
      </div>
      {words && (
        <p className={cx('text-label font-medium', level === 'full' ? 'text-error-text' : 'text-warning-text')}>{words}</p>
      )}
      <p className="text-meta text-ink-tertiary">{COPY.payNotCounted}</p>
    </div>
  );
}
