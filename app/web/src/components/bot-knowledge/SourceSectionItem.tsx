/**
 * Sources (M067): one section of a page or file, as staff read it before a bot may. The switch, the text a
 * bot can use, and under it every line that was held back: struck through, with the words "Held back" and
 * why, so nobody needs the line-through or a colour to understand it. There is no way to use a held line.
 */
import { memo, useState } from 'react';
import type { SourceSection } from '../../lib/bot-sources-types';
import { Button, StatusBadge, Switch } from '../design';
import { SOURCES_COPY, fewerHeldLabel, heldWords, moreHeldLabel } from './botSourcesCopy';
import { LONG_TEXT } from './SourceParts';

/** A page of prices can hold back 200 lines: the first few, and the rest on request. */
const HELD_SHOWN = 5;
/** Subjects that differ from job to job (the codes of the second check). */
const JOB_TO_JOB: ReadonlySet<string> = new Set(['place', 'hours', 'weekly_off', 'notice', 'training']);

export interface SourceSectionItemProps {
  section: SourceSection;
  /** The switch as it stands on the screen (a press shows at once, before it is saved). */
  use: boolean;
  /** Absent: the text is only shown (it is live, or the source is archived). */
  onUse?: (section: SourceSection, use: boolean) => void;
  showMark: boolean;
  /** One below the heading above the list: 4 under a group's title, else 3. */
  level: 3 | 4;
}

export const SourceSectionItem = memo(function SourceSectionItem({ section, use, onUse, showMark, level }: SourceSectionItemProps) {
  const Title = level === 4 ? 'h4' : 'h3';
  const [all, setAll] = useState(false);
  const titleId = `bk-section-${section.id}`;
  const whyId = `${titleId}-why`;
  const held = section.held ?? [];
  const shown = all ? held : held.slice(0, HELD_SHOWN);
  const on = use && !section.locked;
  // What the second check says (S39). A section without usable text was never asked about.
  const judged = section.judged ?? [];
  const jobToJob = judged.some((code) => JOB_TO_JOB.has(code));
  const interview = !section.locked && judged.includes('interview');
  // For all jobs such a section stays off until it is checked (S46); for one job staff may decide.
  const mustCheck = section.lock_reason === 'not_judged';
  const notChecked = mustCheck || (!section.locked && section.body !== null && section.judged === null);
  const why = section.locked
    ? section.lock_reason === 'jobs_differ'
      ? `${SOURCES_COPY.lockedBadge}: ${heldWords(section.lock_reason)}.`
      : mustCheck
        ? SOURCES_COPY.mustCheckNote
        : section.lock_reason
          ? `${SOURCES_COPY.lockedBadge}: ${heldWords(section.lock_reason)}. ${SOURCES_COPY.writeNote}`
          : `${SOURCES_COPY.allHeld} ${SOURCES_COPY.writeNote}`
    : [held.length > 0 && SOURCES_COPY.heldRest, interview && SOURCES_COPY.interviewNote, notChecked && SOURCES_COPY.notCheckedNote]
        .filter(Boolean)
        .join(' ') || null;
  return (
    <li className="min-w-0 border-t border-line py-4 first:border-t-0" data-section-id={section.id}>
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <Title id={titleId} className={`${LONG_TEXT} text-body font-medium text-ink`}>
            {section.title}
          </Title>
          {(section.hidden || section.locked || jobToJob || interview || notChecked || (showMark && section.mark !== 'same')) && (
            <div className="flex flex-wrap gap-2">
              {showMark && section.mark === 'new' && <StatusBadge tone="warning">{SOURCES_COPY.newBadge}</StatusBadge>}
              {showMark && section.mark === 'changed' && <StatusBadge tone="warning">{SOURCES_COPY.changedBadge}</StatusBadge>}
              {section.hidden && <StatusBadge tone="neutral">{SOURCES_COPY.hiddenBadge}</StatusBadge>}
              {section.locked && !mustCheck && <StatusBadge tone="neutral">{SOURCES_COPY.lockedBadge}</StatusBadge>}
              {jobToJob && <StatusBadge tone="neutral">{SOURCES_COPY.jobToJobBadge}</StatusBadge>}
              {interview && <StatusBadge tone="warning">{SOURCES_COPY.interviewBadge}</StatusBadge>}
              {notChecked && <StatusBadge tone="warning">{mustCheck ? SOURCES_COPY.mustCheckBadge : SOURCES_COPY.notCheckedBadge}</StatusBadge>}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-label text-ink-secondary" aria-hidden={onUse && !section.locked ? true : undefined}>
            {on ? SOURCES_COPY.on : SOURCES_COPY.off}
          </span>
          {onUse && !section.locked && (
            <Switch
              checked={on}
              onCheckedChange={(next) => onUse(section, next)}
              aria-labelledby={titleId}
              aria-describedby={why ? whyId : undefined}
              // A finger needs more than the drawn track: the area around it takes the press too.
              className="after:absolute after:-inset-2.5 after:content-['']"
            />
          )}
        </div>
      </div>
      {section.body && <p className={`${LONG_TEXT} mt-2 whitespace-pre-wrap text-body text-ink`}>{section.body}</p>}
      {section.hidden && !section.locked && <p className="mt-2 text-label text-ink-secondary">{SOURCES_COPY.hiddenNote}</p>}
      {held.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {shown.map((line, i) => (
            // Two held lines can read the same; the list never reorders.
            <li key={i} className={`${LONG_TEXT} text-label text-ink-secondary`}>
              <span className="font-medium text-warning-text">
                {SOURCES_COPY.heldBack} ({heldWords(line.reason)}):
              </span>{' '}
              <del className="whitespace-pre-wrap line-through">{line.text}</del>
            </li>
          ))}
        </ul>
      )}
      {held.length > HELD_SHOWN && (
        <Button size="sm" variant="ghost" className="mt-1" aria-expanded={all} aria-describedby={titleId} onClick={() => setAll((v) => !v)}>
          {all ? fewerHeldLabel : moreHeldLabel(held.length)}
        </Button>
      )}
      {why && (
        <p id={whyId} className="mt-2 text-label text-ink-secondary">
          {why}
        </p>
      )}
    </li>
  );
});
