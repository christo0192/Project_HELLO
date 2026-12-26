/**
 * Sources (M067): the parts the list and the review share: the chips, the lines that say how a source
 * stands and what to do, and the meter against the limit. Names, addresses and page text are printed as
 * text only, and break anywhere, so no name can push the page sideways.
 */
import type { SourceRow } from '../../lib/bot-sources-types';
import { isBeingRead, viewOf } from '../../lib/bot-sources';
import { meterLevel, type MeterLevel } from '../../lib/bot-knowledge';
import { formatDate } from '../../lib/datetime';
import { StatusBadge, cx } from '../design';
import { KIND_WORDS, SOURCES_COPY, botWords, changedLine, checkFailedLine, countsLine, heldLine, poolLine, readWords, viewWords } from './botSourcesCopy';

/** Long words, long names, long addresses: break them, never widen the page. */
export const LONG_TEXT = 'min-w-0 break-words [overflow-wrap:anywhere]';

export type JobName = (id: string | null, fallback?: string | null) => string;

export function sourceJob(row: Pick<SourceRow, 'all_jobs' | 'job_mapping_id' | 'job_title'>, jobName: JobName): string {
  return row.all_jobs ? SOURCES_COPY.allJobs : jobName(row.job_mapping_id, row.job_title);
}

export function SourceChips({ row, switchedOn, jobName }: { row: SourceRow; switchedOn: boolean; jobName: JobName }) {
  const status = viewWords(viewOf(row, switchedOn), row.kind);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <StatusBadge tone={status.tone} wrap>
        {status.label}
      </StatusBadge>
      <StatusBadge tone="ink-2" dot={false}>
        {KIND_WORDS[row.kind] ?? KIND_WORDS.link}
      </StatusBadge>
      <StatusBadge tone="ink-2" dot={false}>
        {botWords(row.bot)}
      </StatusBadge>
      <StatusBadge tone="ink-2" dot={false} wrap className="max-w-full break-words [overflow-wrap:anywhere]">
        {sourceJob(row, jobName)}
      </StatusBadge>
    </div>
  );
}

/** Where it came from: the address, or the file's own name when the source is called something else. */
export function sourceOrigin(row: Pick<SourceRow, 'url' | 'file_label' | 'label'>): string | null {
  if (row.url) return row.url;
  return row.file_label && row.file_label !== row.label ? row.file_label : null;
}

interface Line {
  id: string;
  text: string;
  /** A line somebody has to act on. */
  strong?: boolean;
}

/** Every line that is true for this source now, the most pressing first. */
export function sourceLines(row: SourceRow): Line[] {
  const lines: Line[] = [];
  const archived = row.status === 'archived';
  const hasText = row.live !== null || row.waiting !== null;
  if (!archived && row.job_removed) {
    lines.push({ id: 'job', text: row.live ? SOURCES_COPY.jobRemovedLive : SOURCES_COPY.jobRemoved, strong: true });
  }
  if (!archived && row.read.state === 'failed') {
    const why = readWords(row.read.code, row.kind, row.read.host);
    lines.push({ id: 'failed', text: hasText ? `${SOURCES_COPY.lastReadFailed} ${why} ${SOURCES_COPY.textStays}` : why, strong: true });
  }
  if (!archived && isBeingRead(row)) {
    const waiting = row.read.state === 'waiting';
    const time = waiting ? SOURCES_COPY.waitingLine : SOURCES_COPY.readingLine;
    lines.push({
      id: 'reading',
      text: hasText ? `${waiting ? SOURCES_COPY.waitingAgain : SOURCES_COPY.readingAgain}. ${time} ${SOURCES_COPY.oldTextStays}` : time,
    });
  }
  if (!archived && row.status === 'page_changed' && row.live) {
    lines.push({ id: 'changed', text: changedLine(row.kind, row.bot, row.in_use, formatDate(row.live.read_at)), strong: true });
  } else if (!archived && row.live && row.waiting) {
    lines.push({ id: 'edits', text: SOURCES_COPY.editsWaiting, strong: true });
  }
  if (!archived && row.check_failed_since) {
    lines.push({ id: 'check', text: checkFailedLine(formatDate(row.check_failed_since), row.check_failed_code, row.check_failed_host), strong: true });
  }
  const text = row.waiting ?? row.live;
  if (text) {
    const held = heldLine(text.counts.held_lines);
    lines.push({ id: 'counts', text: `${countsLine(text.counts.on, text.counts.sections, text.counts.chars)}.${held ? ` ${held}` : ''}` });
  }
  return lines;
}

export function SourceLines({ row }: { row: SourceRow }) {
  return (
    <>
      {sourceLines(row).map((line) => (
        <p key={line.id} data-line={line.id} className={cx(LONG_TEXT, 'text-label', line.strong ? 'text-ink' : 'text-ink-secondary')}>
          {line.text}
        </p>
      ))}
    </>
  );
}

/** "Live since 26 Dec 2026, by Asha. Read 26 Dec 2026." */
export function sourceDates(row: SourceRow): string {
  const parts: string[] = [];
  if (row.live?.live_at) {
    parts.push(`Live since ${formatDate(row.live.live_at)}${row.live.live_by_name ? `, by ${row.live.live_by_name}` : ''}.`);
  }
  if (row.last_read_at) parts.push(`Read ${formatDate(row.last_read_at)}.`);
  if (parts.length === 0 || row.status === 'archived') {
    parts.push(`Added ${formatDate(row.created_at)}${row.created_by_name ? ` by ${row.created_by_name}` : ''}.`);
  }
  return parts.join(' ');
}

const FILL: Record<MeterLevel, string> = { ok: 'bg-ink-secondary', warn: 'bg-warning', full: 'bg-error' };

/**
 * How much text one bot reads for one job, against the limit. Words and a bar, never the colour alone.
 * `quiet`: the words stand right below already, so only a screen reader gets them here.
 */
export function SourceMeter({ who, chars, max, prefix = '', id, quiet = false }: { who: string; chars: number; max: number; prefix?: string; id: string; quiet?: boolean }) {
  const over = chars > max;
  const level: MeterLevel = over ? 'full' : meterLevel(0, chars, 0, max) === 'ok' ? 'ok' : 'warn';
  const pct = max > 0 ? Math.min(100, Math.round((chars / max) * 100)) : 0;
  return (
    <div className="min-w-0 space-y-1.5" data-level={level}>
      <p id={`${id}-label`} className={quiet ? 'sr-only' : cx(LONG_TEXT, 'text-label', over ? 'font-medium text-error-text' : 'text-ink')}>
        {prefix}
        {poolLine(who, chars, max)}
      </p>
      <div
        role="meter"
        aria-labelledby={`${id}-label`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={over ? SOURCES_COPY.overWords : `${pct} percent full`}
        className="h-2 w-full overflow-hidden rounded-full bg-line"
      >
        <div className={cx('h-full rounded-full', FILL[level])} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
