/**
 * The test-call result card (F3, design 2.3 step 6), from the server's card data only: duration, the
 * Christy verdict and overall score, and the per-metric levels. "Read the transcript" opens the candidate
 * page of the user's own test application; "Call me again" puts that request in the composer (a second
 * call needs a new confirmation card). The recording player in the picture is not part of v1: the card
 * carries no recording link.
 */
import { useId } from 'react';
import { Link } from 'react-router-dom';
import { StatusBadge, buttonClass } from '../../design';
import type { StatusTone } from '../../design';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import { callDuration } from '../../../lib/hiku/format';
import type { HikuTestCallCard as Card } from '../../../lib/hiku/types';
import { AgentAvatar } from '../Avatars';

const VERDICT: Record<NonNullable<Card['verdict']>, { word: string; tone: StatusTone }> = {
  select: { word: 'Select', tone: 'success' },
  borderline: { word: 'Borderline', tone: 'warning' },
  reject: { word: 'Reject', tone: 'danger' },
};

/** NEW: the state of a test call that has not finished. */
const STATE_WORD: Record<Exclude<Card['state'], 'done'>, string> = {
  waiting: 'Waiting for the call',
  calling: 'Calling you',
  in_call: 'On the call',
  scoring: 'Scoring',
  failed: 'Did not connect',
};

export function TestCallCard({ card, onPrefill }: { card: Card; onPrefill: (text: string) => void }) {
  const headingId = useId();
  const done = card.state === 'done';
  const verdict = card.verdict ? VERDICT[card.verdict] : null;
  const title = card.duration_s !== null ? `Test call · ${callDuration(card.duration_s)}` : 'Test call';
  return (
    <section aria-labelledby={headingId} data-hiku-card="test_call" className="overflow-hidden rounded-card border border-line-strong">
      <header className="flex items-start gap-3 border-b border-line px-4 py-3">
        <AgentAvatar letter="C" />
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="text-sm font-semibold text-ink">
            {title}
          </h3>
          <p className="text-label text-ink-secondary">{card.subtitle}</p>
        </div>
        {done && verdict ? (
          <StatusBadge tone={verdict.tone} dot>
            {card.overall_score !== null ? `${verdict.word} · ${card.overall_score}` : verdict.word}
          </StatusBadge>
        ) : !done ? (
          <StatusBadge tone={card.state === 'failed' ? 'danger' : 'neutral'} dot>
            {STATE_WORD[card.state as Exclude<Card['state'], 'done'>]}
          </StatusBadge>
        ) : null}
      </header>
      {card.metrics.length > 0 && (
        <dl className="divide-y divide-line px-4 py-1">
          {card.metrics.map((m) => (
            <div key={m.name} className="flex items-baseline justify-between gap-4 py-1.5 text-sm">
              <dt className="text-ink-secondary">{m.name}</dt>
              <dd className="tabular-nums text-ink">{`${m.level} of ${m.max}`}</dd>
            </div>
          ))}
        </dl>
      )}
      <footer className="flex flex-wrap gap-2 border-t border-line bg-surface-secondary px-4 py-3">
        <Link to={`/candidates/${encodeURIComponent(card.candidate_id)}`} className={buttonClass('secondary', 'sm')}>
          {HIKU_COPY.readTranscript}
        </Link>
        <button type="button" className={buttonClass('secondary', 'sm')} onClick={() => onPrefill(HIKU_COPY.callMeAgain)}>
          {HIKU_COPY.callMeAgain}
        </button>
      </footer>
    </section>
  );
}
