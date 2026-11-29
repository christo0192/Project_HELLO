/**
 * The staged role-play's second score, drawn beside the current one (M037). The owner's rule: it is
 * shown next to the current score until real advisors calibrate it, and it decides nothing. So it takes
 * no verdict family and no ruler: a neutral box, the label "uncalibrated", and the components it is
 * made of, each with the turns it rests on.
 *
 * An incomplete score has no total: "Insufficient evidence" and the components that are known, never a
 * rescaled figure. A component with no evidence says so; it is not a zero. A component with only some of
 * its parts known prints the points known and says the rest is unavailable, so it never reads as a low
 * finished score. A role-play that was not run as designed says why there is no total.
 *
 * Enrolment is a separate line, not a success verdict, and a made-up offer never hides behind a yes:
 * the red flags for HR are counted on the same line, in darker ink (a flag takes no hue: StatusBadge).
 */
import { StatusBadge } from '../design';
import type { StagedEnrolment, StagedScore } from '../../lib/r1-staged-review';

export const STAGED_SCORE_LABEL = 'Staged score · uncalibrated';

export interface StagedScoreBlockProps {
  score: StagedScore;
  enrolment: StagedEnrolment | null;
  redFlags: number;
  /** Opens the recording at a transcript turn. Absent, or false for a turn: the index is printed plainly. */
  canOpenTurn?: (turnIndex: number) => boolean;
  onOpenTurn?: (turnIndex: number) => void;
}

const figure = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/, ''));

function TurnLink({ turnIndex, canOpen, onOpen }: { turnIndex: number; canOpen: boolean; onOpen?: (turnIndex: number) => void }) {
  if (!canOpen || !onOpen) return <span className="text-meta tabular-nums text-ink-tertiary">T{turnIndex}</span>;
  return (
    <button
      type="button"
      aria-label={`Open turn ${turnIndex} in the recording`}
      onClick={() => onOpen(turnIndex)}
      className="rounded-control border border-[var(--control)] px-1.5 text-meta tabular-nums text-ink-secondary transition-colors duration-hover ease-out hover:bg-surface-secondary focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]"
    >
      T{turnIndex}
    </button>
  );
}

export function StagedScoreBlock({ score, enrolment, redFlags, canOpenTurn, onOpenTurn }: StagedScoreBlockProps) {
  return (
    <div className="min-w-0">
      <p className="mb-1.5 text-sm font-semibold text-ink">{STAGED_SCORE_LABEL}</p>
      <div data-staged-score={score.status} className="rounded-card border border-line p-4">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <p className="text-sm text-ink-secondary">Overall</p>
          {score.status === 'complete' && score.overall !== null ? (
            <p className="flex items-baseline gap-0.5">
              <span className="text-stat tabular-nums text-ink">{Math.round(score.overall)}</span>
              <span className="text-sm tabular-nums text-ink-tertiary">/100</span>
            </p>
          ) : score.status === 'insufficient_evidence' ? (
            <StatusBadge tone="warning">Insufficient evidence</StatusBadge>
          ) : (
            <StatusBadge tone="neutral">Unavailable</StatusBadge>
          )}
        </div>

        <dl className="mt-3 divide-y divide-line">
          {score.components.map((part) => (
            <div key={part.key} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-1.5 text-sm">
              <dt className="text-ink-secondary">{part.label}</dt>
              <dd className="flex flex-wrap items-baseline justify-end gap-1.5">
                {part.turnIndices.map((turnIndex) => (
                  <TurnLink key={turnIndex} turnIndex={turnIndex} canOpen={canOpenTurn?.(turnIndex) ?? false} onOpen={onOpenTurn} />
                ))}
                {part.earned === null ? (
                  <span className="text-ink-tertiary">No evidence</span>
                ) : part.partial ? (
                  <span className="text-ink-secondary">
                    <span className="tabular-nums text-ink">{figure(part.earned)}</span> points known, rest unavailable
                  </span>
                ) : (
                  <span className="tabular-nums text-ink">
                    {figure(part.earned)}/{part.max}
                  </span>
                )}
              </dd>
            </div>
          ))}
        </dl>

        {score.administrationFailed && (
          <p className="mt-2 text-sm text-ink-secondary">No total: the role-play did not run as designed.</p>
        )}

        {(score.facts !== null || score.answers !== null) && (
          <p className="mt-2 text-meta text-ink-tertiary">
            {[
              // `coverage.facts`: facts whose discovery credit is known (a volunteered one counts, at zero).
              score.facts !== null && `Facts with evidence: ${score.facts} of 4`,
              score.answers !== null && `Objection answers classified: ${score.answers} of 4`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        )}

        {enrolment && (
          <div className="mt-3 border-t border-line pt-3 text-sm">
            <p className="text-ink">{enrolment.words}</p>
            {enrolment.conditions.length > 0 && <p className="text-ink-secondary">Conditions: {enrolment.conditions.join('; ')}.</p>}
            {enrolment.reason && <p className="text-ink-secondary">{enrolment.reason}</p>}
            {redFlags > 0 && (
              <p className="mt-1">
                <StatusBadge tone="ink" wrap>
                  {redFlags === 1 ? '1 red flag for HR to check' : `${redFlags} red flags for HR to check`}
                </StatusBadge>
              </p>
            )}
          </div>
        )}

        <p className="mt-3 text-meta text-ink-tertiary">
          Not yet calibrated against real advisors. It does not change the recommendation, the status or the round.
        </p>
      </div>
    </div>
  );
}
