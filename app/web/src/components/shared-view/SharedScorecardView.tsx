/**
 * M039: the shared candidate scorecard view. What a shared viewer sees of one
 * candidate, and what a staff member sees on the staff pages' not-found
 * fallback (D5): the candidate's name and role title (D4), the phone screening
 * scorecard and the R1 interview scorecard. Presentational only: it renders the
 * server's projection (`SharedCandidateView`) and nothing else.
 *
 * Built from the staff pages' own pieces and words (M6): the phone v2 card is
 * `CandidateScorecardV2` (the Review tab's), a held card carries the Review
 * tab's hold heading and reason (`evidenceHoldReason`), a v1 card is the legacy `ScoreVerdict` and
 * `Meter`s, the R1 verdict is the review page's `VerdictBlock`, and every
 * recommendation, round status and rating reads through the same label helpers
 * (`RECOMMENDATION_LABELS`, `r1StatusLabel`, `scoreLabel`). No raw enum string
 * reaches the screen.
 *
 * NO LINK OF ANY KIND, and no action: nothing here leaves this candidate. No
 * evidence quote, transcript, recording, contact detail, HR status or HR action
 * is in the projection, so none can be shown (D1, M7).
 */

import { useId } from 'react';
import type { ReactNode } from 'react';
import { StatusBadge } from '../design';
import { cx } from '../design/cx';
import { Meter, SurfaceCard, Tag } from '../design/candidate';
import { FAMILY_CLASSES, ratingFamily } from '../design/tones';
import { ScorePips, ScoreVerdict } from '../session/ScoreVerdict';
import { VerdictBlock } from '../r1-review/VerdictBlock';
import { ViaMeetTag } from '../r1/ViaMeetTag';
import { CandidateHeader } from '../talent/CandidateShell';
import { CandidateScorecardV2 } from '../talent/CandidateScorecardV2';
import { candidateDisplayName } from '../talent/ResumeReviewBadge';
import { formatDateTime } from '../../lib/datetime';
import { evidenceHoldReason } from '../../lib/evidence-hold';
import { RECOMMENDATION_LABELS } from '../../lib/recommendation-labels';
import { R1_RESULT_WITHHELD, r1StatusLabel, r1StatusTone } from '../../lib/r1';
import { formatWeightPercent } from '../../lib/scorecard-weights';
import { isScoreScaleMax, scoreLabel } from '../../types';
import type {
  ScorecardAssessmentDisplay,
  ScorecardRecommendation,
  SharedCandidateView,
  SharedPhoneScorecard,
  SharedR1Round,
  SharedScorecardMetric,
} from '../../types';

/** The R1 rubric is four levels; the shared view carries no scale for it. */
const R1_SCALE_MAX = 4;

/** Position, not colour: full is Select, half Borderline, empty Reject (lib/r1-review `VERDICT_MARK`). */
const VERDICT_MARK = { advance: 'full', hold: 'half', reject: 'empty' } as const;

/** The R1 tab's words for a round with no verdict (R1RoundsPanel), without its pointer to the review. */
const R1_NOT_ENOUGH_ROLEPLAY = 'AI result: not scored. There was not enough role-play to score.';
const R1_NOT_SCORED = 'AI result: not scored.';
/** The review page's line over ratings that gave no usable result (OverviewPanel). */
const R1_UNUSABLE_RATINGS = 'These AI ratings gave no usable result. They are here for human review only.';

/** A titled part of the page. Not a card: the scorecards inside are the boxes (never a box in a box). */
function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="text-section text-[var(--c-ink)]">
        {title}
      </h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Plain({ children }: { children: ReactNode }) {
  return <p className="text-sm text-[var(--c-ink-secondary)]">{children}</p>;
}

function ScoredAt({ value }: { value: string | null }) {
  if (!value) return null;
  return <p className="mb-3 text-label text-[var(--c-ink-secondary)]">Scored {formatDateTime(value)}</p>;
}

/* ── Phone ─────────────────────────────────────────────────────────── */

/** The projection as the Review tab's v2 card reads it, with the staff reader's fallbacks. */
function phoneDisplay(card: SharedPhoneScorecard): ScorecardAssessmentDisplay {
  return {
    status: card.status ?? 'incomplete_evidence',
    scoreScaleMax: isScoreScaleMax(card.score_scale_max) ? card.score_scale_max : 5,
    weightedScore5: card.weighted_score,
    overallScore: card.overall_score,
    recommendation: (card.recommendation ?? 'human_review') as ScorecardRecommendation,
    metrics: card.metrics.map((metric) => ({
      // No id ever reaches this page: a metric without a name reads "Metric N".
      id: '',
      name: metric.name ?? '',
      score: (metric.score ?? null) as ScorecardAssessmentDisplay['metrics'][number]['score'],
      evidenceStatus: metric.evidence_status === 'scored' ? 'scored' : 'insufficient_evidence',
      rationale: metric.rationale ?? '',
      evidenceRefs: [],
      weightBps: metric.weight_bps,
    })),
  };
}

/** v1 dimensions, by the legacy card's names. A dimension with no score of its own is left out. */
const V1_DIMENSIONS: ReadonlyArray<[keyof NonNullable<SharedPhoneScorecard['dimensions']>, string]> = [
  ['communication', 'Communication'],
  ['english', 'English'],
  ['motivation', 'Motivation'],
  ['tone', 'Tone'],
  ['role_fit', 'Role fit'],
];

function PhoneV1({ card }: { card: SharedPhoneScorecard }) {
  const dimensions = card.dimensions;
  const shown = V1_DIMENSIONS.flatMap(([key, label]) => {
    const value = dimensions?.[key];
    return typeof value === 'number' && Number.isFinite(value) ? [{ key, label, value }] : [];
  });
  return (
    <SurfaceCard as="section" label="Overall assessment" className="p-4 sm:p-5">
      <ScoreVerdict overall={card.overall_score} recommendation={card.recommendation} held={card.held} />
      {shown.length > 0 && (
        <div className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
          {shown.map(({ key, label, value }) => (
            <Meter key={key} label={label} value={value} plain={card.held} />
          ))}
        </div>
      )}
    </SurfaceCard>
  );
}

function PhoneScorecard({ card }: { card: SharedPhoneScorecard }) {
  return (
    <div>
      <ScoredAt value={card.scored_at} />
      {card.held && (
        // The Review tab's heading and reason sentence (EvidenceHoldNotice, lib/evidence-hold), without
        // its HR lines (Ashby, status, a re-screen): none of that is this page's to say.
        <div role="note" aria-label="Not enough interview evidence" data-evidence-hold="" className="mb-4 rounded-control border border-glass-ring px-3.5 py-3 text-sm">
          <p className="font-medium text-ink">Not enough interview evidence to decide</p>
          <p className="mt-1 max-w-prose leading-6 text-ink-secondary">
            {evidenceHoldReason({ evidence_reason: card.held_reason, evidence_answered: null, evidence_planned: null })}
          </p>
        </div>
      )}
      {card.kind === 'v2' ? (
        <CandidateScorecardV2 scorecard={phoneDisplay(card)} held={card.held} />
      ) : (
        <PhoneV1 card={card} />
      )}
    </div>
  );
}

/* ── R1 ────────────────────────────────────────────────────────────── */

function R1Metrics({ metrics, unusable }: { metrics: readonly SharedScorecardMetric[]; unusable: boolean }) {
  return (
    <ul aria-label="AI rubric ratings" className="mt-3 divide-y divide-[var(--c-border-light)]">
      {metrics.map((metric, index) => {
        const family = unusable ? null : ratingFamily(metric.score, R1_SCALE_MAX);
        const rated = family ? FAMILY_CLASSES[family].text : null;
        return (
          <li key={index} className="py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <p className="min-w-0">
                <span className="text-sm font-semibold text-[var(--c-ink)]">
                  {metric.name?.trim() || `Metric ${index + 1}`}
                </span>
                {metric.weight_bps !== null && (
                  <span className="ml-2 text-meta tabular-nums text-[var(--c-ink-secondary)]">
                    {formatWeightPercent(metric.weight_bps)}
                  </span>
                )}
              </p>
              {metric.score !== null ? (
                <p className="flex items-center gap-2 whitespace-nowrap">
                  <span className={cx('text-label font-semibold', rated ?? 'text-[var(--c-ink)]')}>
                    {scoreLabel(metric.score, R1_SCALE_MAX)}
                  </span>
                  <ScorePips level={metric.score} max={R1_SCALE_MAX} family={family} />
                  <span aria-hidden="true" className={cx('text-meta tabular-nums', rated ?? 'text-[var(--c-ink-secondary)]')}>
                    {metric.score}/{R1_SCALE_MAX}
                  </span>
                  <span className="sr-only">
                    {metric.score} out of {R1_SCALE_MAX}
                  </span>
                </p>
              ) : (
                <StatusBadge tone="warning">Insufficient evidence</StatusBadge>
              )}
            </div>
            {metric.rationale && (
              <p className="mt-1 max-w-prose text-sm leading-6 text-[var(--c-ink-secondary)]">{metric.rationale}</p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function R1RoundResult({ round }: { round: SharedR1Round }) {
  const { result, scorecard } = round;
  const metrics = scorecard?.metrics ?? [];
  if (result?.state === 'verdict' && result.recommendation) {
    return (
      <div className="mt-3">
        <ScoredAt value={scorecard?.scored_at ?? null} />
        <VerdictBlock
          verdict={{
            word: RECOMMENDATION_LABELS[result.recommendation],
            mark: VERDICT_MARK[result.recommendation],
            overall: result.overall,
          }}
          provisionalNote={null}
          thresholds={null}
        />
        {result.has_warnings && (
          <p className="mt-2">
            <Tag tone="caution" srPrefix="Verdict:">
              With warnings
            </Tag>
          </p>
        )}
        {metrics.length > 0 && <R1Metrics metrics={metrics} unusable={false} />}
      </div>
    );
  }
  if (result) {
    // No verdict: its ratings are shown only when one of them scored, and then as no usable result.
    const scored = metrics.some((metric) => metric.score !== null);
    return (
      <div className="mt-3">
        <Plain>{result.state === 'not_enough_roleplay' ? R1_NOT_ENOUGH_ROLEPLAY : R1_NOT_SCORED}</Plain>
        {scored && (
          <>
            <p className="mt-3 text-sm text-[var(--c-ink-secondary)]">{R1_UNUSABLE_RATINGS}</p>
            <R1Metrics metrics={metrics} unusable />
          </>
        )}
      </div>
    );
  }
  return null;
}

function R1Round({ round, withheld }: { round: SharedR1Round; withheld: boolean }) {
  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="font-medium text-[var(--c-ink)]">Sent {formatDateTime(round.sent_at)}</span>
        {round.status && (
          <Tag tone={r1StatusTone(round.status)} srPrefix="Status:">
            {r1StatusLabel(round.status)}
          </Tag>
        )}
        <ViaMeetTag channel={round.channel} />
      </div>
      {withheld ? (
        <p className="mt-2 text-label text-[var(--c-ink-secondary)]">{R1_RESULT_WITHHELD}</p>
      ) : (
        <R1RoundResult round={round} />
      )}
    </li>
  );
}

/* ── The view ──────────────────────────────────────────────────────── */

export interface SharedScorecardViewProps {
  view: SharedCandidateView;
  /** The page's own header actions (the shared page: who is signed in, Sign out). */
  actions?: ReactNode;
}

export function SharedScorecardView({ view, actions }: SharedScorecardViewProps) {
  const phone = view.phone.scorecard;
  const rounds = view.r1.rounds;
  return (
    <div data-shared-scorecard-view="">
      <CandidateHeader
        divided
        eyebrow="Shared candidate"
        title={candidateDisplayName(view.candidate.display_name)}
        description={view.candidate.role_title ?? undefined}
        actions={actions}
      />

      <div className="mt-4 space-y-4 sm:space-y-6">
        <Section title="Phone screening scorecard">
          {view.withheld ? (
            <Plain>{R1_RESULT_WITHHELD}</Plain>
          ) : phone ? (
            <PhoneScorecard card={phone} />
          ) : (
            <Plain>No phone screening scorecard yet.</Plain>
          )}
        </Section>

        <Section title="R1 interview scorecard">
          {rounds.length === 0 ? (
            <Plain>No R1 interview yet.</Plain>
          ) : (
            <SurfaceCard className="p-4 sm:p-5">
              <ul aria-label="R1 rounds" className="divide-y divide-[var(--c-border-light)]">
                {rounds.map((round, index) => (
                  <R1Round key={index} round={round} withheld={view.withheld} />
                ))}
              </ul>
            </SurfaceCard>
          )}
        </Section>
      </div>
    </div>
  );
}
