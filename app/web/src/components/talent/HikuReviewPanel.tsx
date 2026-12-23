/**
 * HikuReviewPanel (M047): Hiku's own reading of a candidate's phone screening call, on the Phone screening tab.
 *
 *  - Admins and interviewers only, and only while the phone screening tab is open (`enabled`): the read is made then and not before.
 *  - Nothing at all (no empty box) while it reads, when it fails (a 404 is the reviews switch being off, or a
 *    candidate the caller cannot see), when the API does not have the route, and for `none`.
 *  - `withheld` (an open appeal) is one muted line and no opinion.
 *  - Closed by default to one header line (the verdict or the confidence, the date, "May be out of date"), with a
 *    button to open the detail, as the other disclosures on the candidate page do.
 *  - The review changes nothing in the scorecard, the verdict or Ashby, and says so.
 *  - Every word of the review comes from the candidate's call: it is rendered as React text, never as HTML or
 *    markdown. A quote reads "T12: "..."". The transcript pane has no way to be told to jump to a turn from
 *    outside, so a quote is text, not a button.
 */
import { useId, useState } from 'react';
import { scoreLabel } from '../../types';
import type { HikuReviewAgreement, HikuReviewCriterion, HikuReviewEvidence, HikuReviewMetric, HikuReviewResponse, HikuReviewVerdict } from '../../types';
import { formatIstDateTime } from '../../lib/ist-datetime';
import { useCandidateHikuReviewQuery } from '../../lib/query/candidate-detail';
import { GlassPanel } from '../design/GlassPanel';
import { StatusBadge } from '../design/StatusBadge';
import { recommendationMeta } from '../session/scorecard-read';

type Review = Extract<HikuReviewResponse, { state: 'review' }>;

const VERDICT_AS_RECOMMENDATION: Record<Exclude<HikuReviewVerdict, 'cannot_judge'>, string> = {
  select: 'advance',
  borderline: 'hold',
  reject: 'reject',
};

function verdictMeta(verdict: HikuReviewVerdict | undefined) {
  if (verdict === undefined) return null;
  if (verdict === 'cannot_judge') return { label: 'Cannot judge', tone: 'neutral' as const };
  return recommendationMeta(VERDICT_AS_RECOMMENDATION[verdict]);
}

const AGREEMENT_WORDS: Record<HikuReviewAgreement, string> = {
  agrees: 'Hiku agrees with Christy',
  more_positive: 'Hiku is more positive than Christy',
  more_negative: 'Hiku is more negative than Christy',
  uncertain: "Hiku can't tell if it agrees with Christy",
  not_comparable: 'Not comparable with Christy',
};

const RESULT_WORDS: Record<string, string> = {
  meets: 'Meets',
  does_not_meet: 'Does not meet',
  answered: 'Answered',
  unclear: 'Unclear',
  not_asked: 'Not asked',
};

const CONFIDENCE_WORDS = { high: 'High', medium: 'Medium', low: 'Low' } as const;

const humanize = (v: string): string => {
  const t = v.replace(/_/g, ' ').trim();
  return t === '' ? t : t.charAt(0).toUpperCase() + t.slice(1);
};

const asNumber = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A short "why" for the confidence, from the numbers the API stored with it. */
function confidenceWhy(basis: Review['confidence_basis']): string {
  const parts: string[] = [];
  const ratio = asNumber(basis.answered_ratio);
  if (ratio !== null) parts.push(`${Math.round(ratio * 100)}% of the planned answers covered`);
  const total = asNumber(basis.decisive_total);
  const withQuote = asNumber(basis.decisive_with_quote);
  if (total !== null && total > 0 && withQuote !== null) {
    parts.push(withQuote >= total ? 'every finding has a quote' : `${withQuote} of ${total} findings have a quote`);
  }
  if (basis.transcript_cut === true) parts.push('the transcript was cut');
  if (basis.session_completed === false) parts.push('the call did not finish');
  if (basis.scorer_partial === true) parts.push("Christy's scorecard is partial");
  const dropped = asNumber(basis.quotes_dropped);
  if (dropped !== null && dropped > 0) parts.push(`${dropped} ${dropped === 1 ? 'quote' : 'quotes'} could not be checked and ${dropped === 1 ? 'was' : 'were'} left out`);
  if (typeof basis.cannot_judge_reason === 'string' && basis.cannot_judge_reason !== '') parts.push(humanize(basis.cannot_judge_reason).toLowerCase());
  const text = parts.join('; ');
  return text === '' ? '' : text.charAt(0).toUpperCase() + text.slice(1);
}

function Quotes({ evidence }: { evidence: readonly HikuReviewEvidence[] }) {
  if (evidence.length === 0) return null;
  return (
    <ul className="mt-1 flex flex-col gap-0.5" data-hiku-quotes="">
      {evidence.map((e, i) => (
        <li key={`${e.turn}-${i}`} className="min-w-0 break-words text-label leading-5 text-[var(--c-ink-secondary)]">
          {/* Text, never HTML: the words are the candidate's. `dir="auto"` isolates them, so a control
              character in them cannot reorder the text beside them. */}
          <span className="tabular-nums font-medium">{`T${e.turn}: `}</span>
          {'\u201C'}
          <span dir="auto">{e.quote}</span>
          {'\u201D'}
        </li>
      ))}
    </ul>
  );
}

function levelWord(level: number | null, none: string): string {
  return level === null ? none : scoreLabel(level, 4);
}

function MetricRow({ metric }: { metric: HikuReviewMetric }) {
  return (
    <li className="border-b border-rule py-2 last:border-b-0" data-hiku-metric={metric.key ?? undefined}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 dir="auto" className="min-w-0 break-words text-sm font-medium text-[var(--c-ink)]">{metric.name}</h4>
        <span className="text-label text-[var(--c-ink-secondary)]">
          {`Hiku: ${levelWord(metric.level, 'not judged')}`}
          <span aria-hidden="true">{' · '}</span>
          <span className="sr-only">, </span>
          {`Christy: ${levelWord(metric.scorer_level, 'not scored')}`}
        </span>
      </div>
      {metric.finding !== '' && <p dir="auto" className="mt-1 break-words text-label leading-5 text-[var(--c-ink)]">{metric.finding}</p>}
      <Quotes evidence={metric.evidence} />
    </li>
  );
}

function CriterionRow({ criterion }: { criterion: HikuReviewCriterion }) {
  const result = criterion.result ? (RESULT_WORDS[criterion.result] ?? humanize(criterion.result)) : 'Unclear';
  return (
    <li className="border-b border-rule py-2 last:border-b-0" data-hiku-criterion={criterion.key ?? undefined}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 dir="auto" className="min-w-0 break-words text-sm font-medium text-[var(--c-ink)]">{criterion.label}</h4>
        <span className="text-label text-[var(--c-ink-secondary)]">{result}</span>
      </div>
      {criterion.finding !== '' && <p dir="auto" className="mt-1 break-words text-label leading-5 text-[var(--c-ink)]">{criterion.finding}</p>}
      <Quotes evidence={criterion.evidence} />
    </li>
  );
}

function ReviewBody({ review, bodyId, open }: { review: Review; bodyId: string; open: boolean }) {
  const verdict = review.verdict_shown ? verdictMeta(review.verdict) : null;
  const christy = review.verdict_shown && review.scorer_recommendation ? recommendationMeta(review.scorer_recommendation) : null;
  const why = confidenceWhy(review.confidence_basis);
  return (
    <div id={bodyId} hidden={!open} data-hiku-review-body="">
      <p className="mt-2 text-label leading-5 text-[var(--c-ink-secondary)]">
        Hiku&rsquo;s own reading of this call. It changes nothing in the scorecard or in Ashby.
      </p>

      {verdict && (
        <div className="mt-3" data-hiku-verdict="">
          <h3 className="text-label font-medium text-[var(--c-ink)]">Verdict</h3>
          <p className="mt-1 text-sm text-[var(--c-ink)]">
            {`Hiku: ${verdict.label}`}
            <span aria-hidden="true">{' · '}</span>
            <span className="sr-only">, </span>
            {`Christy: ${christy ? christy.label : 'no recommendation'}`}
          </p>
          {review.agreement && <p className="mt-0.5 text-label text-[var(--c-ink-secondary)]">{AGREEMENT_WORDS[review.agreement]}</p>}
          <p className="mt-0.5 text-label text-[var(--c-ink-secondary)]">Not yet measured against TA decisions.</p>
        </div>
      )}

      <div className="mt-3" data-hiku-confidence="">
        <h3 className="text-label font-medium text-[var(--c-ink)]">Confidence</h3>
        <p className="mt-1 text-sm text-[var(--c-ink)]">{CONFIDENCE_WORDS[review.confidence]}</p>
        {why !== '' && <p className="mt-0.5 text-label text-[var(--c-ink-secondary)]">{why}</p>}
      </div>

      {review.summary !== '' && (
        <div className="mt-3">
          <h3 className="text-label font-medium text-[var(--c-ink)]">Summary</h3>
          <p dir="auto" className="mt-1 break-words text-sm leading-5 text-[var(--c-ink)]" data-hiku-summary="">{review.summary}</p>
        </div>
      )}

      {review.metrics.length > 0 && (
        <div className="mt-3">
          <h3 className="text-label font-medium text-[var(--c-ink)]">Scorecard metrics</h3>
          <ul className="mt-1">
            {review.metrics.map((m, i) => <MetricRow key={`${m.key ?? 'm'}-${i}`} metric={m} />)}
          </ul>
        </div>
      )}

      {review.criteria.length > 0 && (
        <div className="mt-3">
          <h3 className="text-label font-medium text-[var(--c-ink)]">Questions asked</h3>
          <ul className="mt-1">
            {review.criteria.map((c, i) => <CriterionRow key={`${c.key ?? 'c'}-${i}`} criterion={c} />)}
          </ul>
        </div>
      )}
    </div>
  );
}

function ReviewCard({ review }: { review: Review }) {
  const [open, setOpen] = useState(false);
  const headingId = useId();
  const bodyId = useId();
  const verdict = review.verdict_shown ? verdictMeta(review.verdict) : null;
  return (
    <GlassPanel level="ruled" as="section" aria-labelledby={headingId} padding="none" className="mt-4 min-w-0 py-1" data-hiku-review="">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id={headingId} className="text-section text-[var(--c-ink)]">Hiku&rsquo;s review</h2>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((o) => !o)}
          className="textlink inline-flex min-h-9 items-center rounded-control text-label font-medium text-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)] [@media(pointer:coarse)]:min-h-11"
        >
          {open ? 'Hide review' : 'Show review'}
        </button>
      </div>
      <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-label text-[var(--c-ink-secondary)]" data-hiku-review-line="">
        {verdict ? (
          <StatusBadge tone={verdict.tone}>{`Hiku: ${verdict.label}`}</StatusBadge>
        ) : (
          <span>{`Confidence: ${CONFIDENCE_WORDS[review.confidence]}`}</span>
        )}
        <span>{`Reviewed on ${formatIstDateTime(review.reviewed_at)}`}</span>
        {review.stale && <StatusBadge tone="warning">May be out of date</StatusBadge>}
      </p>
      <ReviewBody review={review} bodyId={bodyId} open={open} />
    </GlassPanel>
  );
}

export function HikuReviewPanel({ candidateId, enabled }: { candidateId: string; enabled: boolean }) {
  const query = useCandidateHikuReviewQuery(candidateId, enabled);
  if (!enabled || query.error || !query.data) return null;
  const data = query.data;
  if (data.state === 'withheld') {
    return (
      <p className="mt-4 text-label text-[var(--c-ink-secondary)]" data-hiku-review-withheld="">
        Hiku&rsquo;s review is withheld while an appeal is open.
      </p>
    );
  }
  if (data.state !== 'review') return null;
  return <ReviewCard review={data} />;
}
