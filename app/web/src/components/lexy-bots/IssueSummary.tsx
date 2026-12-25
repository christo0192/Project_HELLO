/**
 * What stops a publish, at the top of the editor, with a link to each field (design 1.1 item 7, 7.4).
 * Shown after a publish attempt; its heading takes focus so a keyboard and screen reader user lands on
 * it. Warnings never block and are listed under it, quieter. Both lists are in page order: Questions
 * (introduction, checks, main interview by section and topic, closing), then Scorecard, then Settings.
 */
import { useEffect, useRef } from 'react';
import { InlineNotice } from '../design';
import type { LexyIssue, LexyScript } from '../../lib/lexy-bots';
import { compareOrder, issueLine, issueOrder, issueTarget, tabRank } from './script-model';
import type { IssueTarget } from './script-model';

export interface IssueSummaryProps {
  errors: LexyIssue[];
  warnings: LexyIssue[];
  /** Fields whose typed text is not a valid value yet (out of range): listed with the errors. */
  typed?: Array<{ fieldId: string; tab: IssueTarget['tab']; where: string; message: string }>;
  script: LexyScript;
  /** Bumped on every publish attempt, so the heading takes focus again. */
  attempt: number;
  onGo: (target: IssueTarget) => void;
}

interface Entry {
  key: string;
  target: IssueTarget;
  text: string;
  order: number[];
}

function entriesOf(issues: LexyIssue[], script: LexyScript, kind: 'error' | 'warning'): Entry[] {
  return issues.map((issue, index) => ({
    key: `${issue.path}-${issue.code}-${index}`,
    target: issueTarget(issue, script),
    text: issueLine(issue, script, kind),
    order: issueOrder(issue),
  }));
}

function IssueLinks({ entries, onGo }: { entries: Entry[]; onGo: (target: IssueTarget) => void }) {
  const sorted = [...entries].sort((a, b) => compareOrder(a.order, b.order));
  return (
    <ul className="mt-2 list-disc space-y-1 pl-5">
      {sorted.map((entry) => (
        <li key={entry.key}>
          <a
            href={`#${entry.target.fieldId}`}
            className="textlink text-left text-label"
            onClick={(event) => {
              event.preventDefault();
              onGo(entry.target);
            }}
          >
            {entry.text}
          </a>
        </li>
      ))}
    </ul>
  );
}

export function IssueSummary({ errors, warnings, typed = [], script, attempt, onGo }: IssueSummaryProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  const count = errors.length + typed.length;
  useEffect(() => {
    if (attempt > 0 && count > 0) heading.current?.focus();
  }, [attempt, count]);

  if (count === 0 && warnings.length === 0) return null;
  return (
    <div className="flex flex-col gap-3" data-lexy-issues="">
      {count > 0 && (
        <InlineNotice tone="danger" role="none">
          <h2 ref={heading} tabIndex={-1} className="text-label font-semibold text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink">
            {count === 1 ? '1 thing to fix before publishing' : `${count} things to fix before publishing`}
          </h2>
          <IssueLinks
            entries={[
              ...typed.map((issue) => ({
                key: `typed-${issue.fieldId}`,
                target: { tab: issue.tab, fieldId: issue.fieldId, where: issue.where, open: [] },
                text: `${issue.where}: ${issue.message}`,
                order: [tabRank(issue.tab)],
              })),
              ...entriesOf(errors, script, 'error'),
            ]}
            onGo={onGo}
          />
        </InlineNotice>
      )}
      {warnings.length > 0 && (
        <InlineNotice tone="warning" role="none">
          <h2 className="text-label font-semibold text-ink">
            {warnings.length === 1 ? '1 thing to check (it does not block publishing)' : `${warnings.length} things to check (they do not block publishing)`}
          </h2>
          <IssueLinks entries={entriesOf(warnings, script, 'warning')} onGo={onGo} />
        </InlineNotice>
      )}
    </div>
  );
}
