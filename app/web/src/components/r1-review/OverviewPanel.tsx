/**
 * Overview: the AI result, labelled AI, and everything that should slow a reader down before they
 * trust it. All five metric rows are open: this is Readout's scorecard panel, drawn as printed rows
 * rather than a band. A quote is a button that opens Recording at the turn it came from.
 *
 * What it says depends on where the round stands (`reviewStage`), and an appeal outranks everything.
 * The appeal and recording sentences are the existing ones, used verbatim.
 */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button, cx, InlineNotice, StatusBadge } from '../design';
import { FAMILY_CLASSES, ratingFamily, verdictFamily } from '../design/tones';
import { ScorePips } from '../session/ScoreVerdict';
import { formatDateTime } from '../../lib/datetime';
import { isEvidenceInsufficient } from '../../lib/evidence-hold';
import { R1_RESULT_WITHHELD, openUntilLead } from '../../lib/r1';
import { attemptLabels, clockText } from '../../lib/r1-recording';
import {
  assessmentVerdictOf,
  evidenceMarks,
  neededReveals,
  notScoredSentence,
  phoneResultWords,
  placeTurns,
  replacedAssessmentOf,
  reviewStage,
  trustChecks,
  verdictWarningSentence,
} from '../../lib/r1-review';
import type { EvidenceMark, NeedReveal, PlacedTurn } from '../../lib/r1-review';
import { stagedCallMapFor, stagedScoreOf } from '../../lib/r1-staged-review';
import type { R1ReviewAttempt, R1ReviewMetric, R1ReviewResponse } from '../../lib/r1-types';
import { formatWeightPercent } from '../../lib/scorecard-weights';
import { scoreLabel } from '../../types';
import { CallMapPanel } from './CallMapPanel';
import { StagedScoreBlock } from './StagedScoreBlock';
import { VerdictBlock } from './VerdictBlock';

/** Where a seek chip or a quote points. */
export interface TurnTarget {
  /** The attempt, by session: a restart shares its `attempt_number`. */
  sessionId: string;
  row: number;
  sec: number | null;
}

export interface OverviewPanelProps {
  review: R1ReviewResponse;
  /** The attempt on screen. What is checked below is the attempt that was scored, when that differs. */
  attempt: R1ReviewAttempt | null;
  candidateName: string;
  onOpenTurn: (target: TurnTarget) => void;
  /** Read the round again: this page does not poll. */
  onCheckAgain: () => void;
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-b border-line pb-2">
        <h2 id={id} className="text-section text-ink">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** "T12 · 2:05", or "T12" when nothing anchors the turn on a recording. The call map prints positions with it too. */
export function SeekChip({ turnIndex, sec }: { turnIndex: number; sec: number | null }) {
  return (
    <span className="shrink-0 whitespace-nowrap font-mono text-meta text-ink-secondary">
      T{turnIndex}
      {sec !== null && ` · ${clockText(sec)}`}
    </span>
  );
}

function Quote({ mark, onOpen }: { mark: EvidenceMark; onOpen: () => void }) {
  const body = (
    <>
      <span aria-hidden="true" className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-evidence border border-ink px-0.5 font-mono text-meta leading-none text-ink">
        {mark.number}
      </span>
      <SeekChip turnIndex={mark.turnIndex} sec={mark.startSec} />
      <span className="min-w-0 text-sm text-ink">
        <span className="bg-wash">{mark.quote}</span>
      </span>
    </>
  );
  const shape = 'flex w-full items-start gap-2 rounded-control border px-2.5 py-1.5 text-left';
  if (mark.row === null) return <p className={`${shape} border-line`}>{body}</p>;
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`${shape} border-[var(--control)] transition-colors duration-hover ease-out hover:bg-surface-secondary focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]`}
    >
      {body}
    </button>
  );
}

function MetricRow({
  metric,
  index,
  scaleMax,
  quotes,
  detailHidden,
  unusable,
  onOpenQuote,
}: {
  metric: R1ReviewMetric;
  index: number;
  scaleMax: number;
  quotes: readonly EvidenceMark[];
  /** The API left the rationale out with the transcript. */
  detailHidden: boolean;
  /** The page has just said these ratings gave no usable result, so none takes a family. */
  unusable: boolean;
  onOpenQuote: (mark: EvidenceMark) => void;
}) {
  const family = unusable ? null : ratingFamily(metric.score, scaleMax);
  const rated = family ? FAMILY_CLASSES[family].text : null;
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <p className="min-w-0">
          <span className="text-sm font-semibold text-ink">{metric.name?.trim() || `Metric ${index + 1}`}</span>
          {metric.weight_bps !== null && (
            <span className="ml-2 text-meta tabular-nums text-ink-tertiary">{formatWeightPercent(metric.weight_bps)}</span>
          )}
        </p>
        {metric.score !== null ? (
          <p className="flex items-center gap-2 whitespace-nowrap">
            <span className={cx('text-label font-semibold', rated ?? 'text-ink')}>{scoreLabel(metric.score, scaleMax as 4)}</span>
            <ScorePips level={metric.score} max={scaleMax} family={family} />
            <span aria-hidden="true" className={cx('text-meta tabular-nums', rated ?? 'text-ink-tertiary')}>
              {metric.score}/{scaleMax}
            </span>
            <span className="sr-only">
              {metric.score} out of {scaleMax}
            </span>
          </p>
        ) : (
          // Not a rating, so not on the rating's scale: it needs a second look.
          <StatusBadge tone="warning">Insufficient evidence</StatusBadge>
        )}
      </div>
      {metric.rationale && <p className="mt-1 max-w-prose text-sm leading-6 text-ink-secondary">{metric.rationale}</p>}
      {detailHidden && <p className="mt-1 text-sm text-ink-secondary">Detail hidden with the transcript.</p>}
      {quotes.length > 0 && (
        <div className="mt-2 space-y-1.5">
          {quotes.map((mark) => (
            <Quote key={mark.number} mark={mark} onOpen={() => onOpenQuote(mark)} />
          ))}
        </div>
      )}
    </li>
  );
}

function Needs({ reveals, onOpen }: { reveals: readonly NeedReveal[]; onOpen: (reveal: NeedReveal) => void }) {
  const revealed = reveals.filter((reveal) => reveal.revealed).length;
  return (
    <Section
      title="Needs revealed"
      aside={<span className="text-meta tabular-nums text-ink-tertiary">{revealed} of {reveals.length} revealed</span>}
    >
      <ul className="divide-y divide-line">
        {reveals.map((reveal) => (
          <li key={reveal.need} className="flex min-h-9 items-center justify-between gap-3 py-1.5 text-sm">
            <span className="text-ink">{reveal.label}</span>
            {!reveal.revealed ? (
              <span className="text-ink-tertiary">Not revealed</span>
            ) : reveal.turnIndex === null ? (
              <span className="text-ink-secondary">Revealed, turn unknown</span>
            ) : reveal.row === null ? (
              <SeekChip turnIndex={reveal.turnIndex} sec={null} />
            ) : (
              <button
                type="button"
                onClick={() => onOpen(reveal)}
                className="rounded-control border border-[var(--control)] px-2 py-0.5 transition-colors duration-hover ease-out hover:bg-surface-secondary focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]"
              >
                <SeekChip turnIndex={reveal.turnIndex} sec={reveal.startSec} />
              </button>
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function StateLine({ children, onCheckAgain }: { children: ReactNode; onCheckAgain?: () => void }) {
  return (
    <div className="max-w-prose space-y-3 py-8">
      <p className="text-sm text-ink-secondary">{children}</p>
      {onCheckAgain && (
        <Button variant="secondary" size="sm" onClick={onCheckAgain}>
          Check again
        </Button>
      )}
    </div>
  );
}

function PhoneLine({ review }: { review: R1ReviewResponse }) {
  const phone = review.phone_screening;
  if (!phone) return null;
  const result = phoneResultWords(phone);
  // A held score is no verdict, so its words take no hue. A figure with no verdict has none either.
  const family = isEvidenceInsufficient(phone) ? null : verdictFamily(phone.recommendation);
  return (
    <p className="text-sm text-ink-secondary">
      Phone screening: {result && (
        <>
          <span className={family ? FAMILY_CLASSES[family].text : undefined}>{result}</span>
          {' (AI). '}
        </>
      )}
      <Link
        to={`/candidates/${review.round.candidate_id}?tab=phone`}
        className="text-ink underline underline-offset-2 hover:text-ink-secondary focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]"
      >
        Open the candidate
      </Link>
    </p>
  );
}

/**
 * The attempt on screen may hold a scorecard a later attempt replaced. It reads like any other, as that
 * attempt's own result, and says that it no longer stands as the round's.
 */
export function OverviewPanel(props: OverviewPanelProps) {
  const { review, attempt } = props;
  const replaced = replacedAssessmentOf(review, attempt);
  if (!replaced) return <AttemptResult {...props} replaced={false} />;
  const round = { ...review.round, recommendation: replaced.recommendation, overall: replaced.overall_score };
  return <AttemptResult {...props} review={{ ...review, round, assessment: replaced }} replaced />;
}

function AttemptResult({ review, attempt, candidateName, onOpenTurn, onCheckAgain, replaced }: OverviewPanelProps & { replaced: boolean }) {
  const { round, assessment, attempts, events } = review;
  const stage = reviewStage(review, Date.now());

  if (stage === 'withheld') {
    // A staged attempt keeps its stage timings: structural, not evaluative (M037). Legacy is unchanged.
    const held = attempt ? stagedCallMapFor(review.call_maps, attempt.session_id, placeTurns(attempt, candidateName, null), true) : null;
    if (!held) return <StateLine>{R1_RESULT_WITHHELD}</StateLine>;
    return (
      <div className="space-y-2">
        <StateLine>{R1_RESULT_WITHHELD}</StateLine>
        <CallMapPanel view={held} Chip={SeekChip} onOpen={(evidence) => evidence.row !== null && onOpenTurn({ sessionId: attempt!.session_id, row: evidence.row, sec: evidence.startSec })} />
      </div>
    );
  }
  if (stage === 'invited') return <StateLine>{openUntilLead(round)} {formatDateTime(round.expires_at)}.</StateLine>;
  if (stage === 'in_progress') {
    return (
      <StateLine onCheckAgain={onCheckAgain}>
        The interview is in progress. The review opens here once it ends. {openUntilLead(round)} {formatDateTime(round.expires_at)}.
      </StateLine>
    );
  }
  // An attempt ended without counting, so the round waits on its link with nobody in it.
  if (stage === 'link_open') {
    return <StateLine onCheckAgain={onCheckAgain}>No interview is running. {openUntilLead(round)} {formatDateTime(round.expires_at)}.</StateLine>;
  }
  if (stage === 'scoring') {
    return <StateLine onCheckAgain={onCheckAgain}>Scoring in progress. The result appears here once it is ready.</StateLine>;
  }
  if (stage === 'closed') return <StateLine>This round ended without a scored interview.</StateLine>;
  if (!assessment) return null;

  // Evidence belongs to the attempt that was scored, whichever attempt is on screen.
  const scoredIndex = attempts.findIndex((item) => item.session_id === assessment.session_id);
  const scored = attempts[scoredIndex] ?? attempt;
  // The attempt switcher looks page-wide, and this result stays with the attempt it came from.
  const scoredLabel = attempts.length > 1 && scoredIndex >= 0 ? attemptLabels(attempts)[scoredIndex] : null;
  const turns: PlacedTurn[] = scored ? placeTurns(scored, candidateName, assessment) : [];
  const marks = evidenceMarks(assessment, turns);
  const reveals = scored ? neededReveals(events, scored.session_id, turns) : [];
  const checks = trustChecks(assessment, scored);
  const scaleMax = assessment.score_scale_max ?? 4;
  const verdict = stage === 'scored' ? assessmentVerdictOf(assessment, round) : null;
  // A verdict with warnings reads as a verdict, with one plain line saying to check the list beside it.
  const warning = verdict ? verdictWarningSentence(assessment) : null;
  const metrics = assessment.metric_results;
  const scoredCount = metrics.filter((metric) => metric.score !== null).length;
  const provisional = assessment.scoring_status === 'incomplete_evidence' && verdict !== null;
  // A placeholder row repeats one operator's sentence five times, and scores nothing.
  const showMetrics = stage === 'scored' || assessment.r1.outcome === 'scored';
  const open = (row: number | null, sec: number | null) => {
    if (scored && row !== null) onOpenTurn({ sessionId: scored.session_id, row, sec });
  };
  // M037: a staged attempt adds its call map and an uncalibrated second score. Both are null for legacy.
  const callMap = scored ? stagedCallMapFor(review.call_maps, scored.session_id, turns, round.scores_withheld) : null;
  const stagedScore = stagedScoreOf(assessment.r1);
  const turnRow = (turnIndex: number) => {
    const matches = turns.filter((turn) => turn.turn_index === turnIndex);
    return matches.length === 1 ? matches[0] : null;
  };
  const current =
    stage === 'not_scored' ? (
      <p className="text-section text-ink">{notScoredSentence(assessment)}</p>
    ) : (
      verdict && (
        <VerdictBlock
          verdict={verdict}
          provisionalNote={provisional ? `Provisional · ${scoredCount} of ${metrics.length} metrics` : null}
          thresholds={assessment.r1.thresholds}
        />
      )
    );

  return (
    <div className="grid gap-x-8 gap-y-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="min-w-0 space-y-6">
        <Section
          title="AI recommendation"
          aside={<span className="text-meta text-ink-tertiary">AI scoring of this interview. Not a hiring decision.</span>}
        >
          <div className="mt-3">
            {stagedScore ? (
              // Side by side where there is room, stacked where there is not. The current score stays first.
              <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-1 min-[1180px]:grid-cols-2">
                <div className="min-w-0">
                  <p className="mb-1.5 text-sm font-semibold text-ink">Current score</p>
                  {current}
                </div>
                <StagedScoreBlock
                  score={stagedScore}
                  enrolment={callMap?.enrolment ?? null}
                  redFlags={callMap ? callMap.redFlags.length + callMap.redFlagsNotListed : 0}
                  canOpenTurn={(turnIndex) => turnRow(turnIndex) !== null}
                  onOpenTurn={(turnIndex) => {
                    const turn = turnRow(turnIndex);
                    if (turn) open(turn.row, turn.startSec);
                  }}
                />
              </div>
            ) : (
              current
            )}
            {(warning || provisional) && (
              // A verdict with warnings and a provisional score both need a second look, in the same family
              // as the stamp above them (see RoleScorecardView): one notice, a line each.
              <InlineNotice tone="warning" role="none" className="mt-3">
                {warning && <span className="block">{warning}</span>}
                {provisional && (
                  <span className={warning ? 'mt-2 block' : 'block'}>
                    {`Provisional: scored from ${scoredCount} of ${metrics.length} metrics. The others lacked evidence and are left out of the weighted score, so confirm before deciding.`}
                  </span>
                )}
              </InlineNotice>
            )}
            {scoredLabel && (
              <p className="mt-2 text-sm text-ink-secondary">
                This result is for {scoredLabel}.{replaced ? ' A later attempt replaced it as the result of this round.' : ''}
              </p>
            )}
          </div>
        </Section>

        {showMetrics && metrics.length > 0 && (
          <Section
            title="AI rubric ratings"
            aside={<span className="text-meta text-ink-tertiary">Weight, rating out of {scaleMax}</span>}
          >
            {stage === 'not_scored' && (
              <p className="pt-3 text-sm text-ink-secondary">These AI ratings gave no usable result. They are here for human review only.</p>
            )}
            <ul aria-label="AI rubric ratings" className="divide-y divide-line">
              {metrics.map((metric, index) => (
                <MetricRow
                  key={metric.metric_id || index}
                  metric={metric}
                  index={index}
                  scaleMax={scaleMax}
                  quotes={marks.filter((mark) => mark.metricId === metric.metric_id)}
                  detailHidden={scored?.transcript_hidden === true}
                  unusable={stage === 'not_scored'}
                  onOpenQuote={(mark) => open(mark.row, mark.startSec)}
                />
              ))}
            </ul>
          </Section>
        )}

        {callMap && <CallMapPanel view={callMap} Chip={SeekChip} onOpen={(evidence) => open(evidence.row, evidence.startSec)} />}
      </div>

      <div className="min-w-0 space-y-6">
        <Section title="Check before trusting it">
          {checks.length === 0 ? (
            <p className="pt-3 text-sm text-ink-secondary">Nothing to flag.</p>
          ) : (
            <ul className="divide-y divide-line">
              {checks.map((check) => (
                <li key={check.key} className="py-2 text-sm text-ink">
                  {check.text}
                </li>
              ))}
            </ul>
          )}
        </Section>
        {reveals.length > 0 && <Needs reveals={reveals} onOpen={(reveal) => open(reveal.row, reveal.startSec)} />}
        <PhoneLine review={review} />
      </div>
    </div>
  );
}
