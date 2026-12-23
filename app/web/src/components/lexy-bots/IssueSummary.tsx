/**
 * What stops a publish, at the top of the editor, with a link to each field (design 1.1 item 7, 7.4).
 * Shown after a publish attempt; its heading takes focus so a keyboard and screen reader user lands on
 * it. Warnings never block and are listed under it, quieter.
 */
import { useEffect, useRef } from 'react';
import { InlineNotice } from '../design';
import type { LexyIssue, LexyScript } from '../../lib/lexy-bots';
import { issueTarget, issueWords } from './script-model';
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

function IssueLinks({ issues, script, onGo }: { issues: LexyIssue[]; script: LexyScript; onGo: (target: IssueTarget) => void }) {
  return (
    <ul className="mt-2 list-disc space-y-1 pl-5">
      {issues.map((issue, index) => {
        const target = issueTarget(issue, script);
        return (
          <li key={`${issue.path}-${issue.code}-${index}`}>
            <a
              href={`#${target.fieldId}`}
              className="textlink text-left text-label"
              onClick={(event) => {
                event.preventDefault();
                onGo(target);
              }}
            >
              {target.where}: {issueWords(issue.code)}
            </a>
          </li>
        );
      })}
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
          {typed.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {typed.map((issue) => (
                <li key={issue.fieldId}>
                  <a
                    href={`#${issue.fieldId}`}
                    className="textlink text-left text-label"
                    onClick={(event) => {
                      event.preventDefault();
                      onGo({ tab: issue.tab, fieldId: issue.fieldId, where: issue.where, open: [] });
                    }}
                  >
                    {issue.where}: {issue.message}
                  </a>
                </li>
              ))}
            </ul>
          )}
          {errors.length > 0 && <IssueLinks issues={errors} script={script} onGo={onGo} />}
        </InlineNotice>
      )}
      {warnings.length > 0 && (
        <InlineNotice tone="warning" role="none">
          <h2 className="text-label font-semibold text-ink">
            {warnings.length === 1 ? '1 thing to check (it does not block publishing)' : `${warnings.length} things to check (they do not block publishing)`}
          </h2>
          <IssueLinks issues={warnings} script={script} onGo={onGo} />
        </InlineNotice>
      )}
    </div>
  );
}
