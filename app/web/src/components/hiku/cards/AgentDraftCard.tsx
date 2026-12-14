/**
 * The agent card (F2), from the server's card data only: the agent's name and line, its state, the first
 * questions as saved, and how many more. "Review all N questions" opens Agents (the Roles page has no
 * deep link to one agent today, so it opens the list); "Change the opener" puts that request in the
 * composer for the user to send.
 */
import { useId } from 'react';
import { Link } from 'react-router-dom';
import { buttonClass } from '../../design';
import { Tag } from '../../design/Tag';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import type { HikuAgentDraftCard as Card } from '../../../lib/hiku/types';
import { AgentAvatar } from '../Avatars';

const STATUS_WORD: Record<Card['status'], string> = { draft: 'Draft', saved: 'Saved', live: 'Live' };

export function AgentDraftCard({ card, onPrefill }: { card: Card; onPrefill: (text: string) => void }) {
  const headingId = useId();
  const more = Math.max(0, card.question_count - card.questions.length);
  return (
    <section aria-labelledby={headingId} data-hiku-card="agent_draft" className="overflow-hidden rounded-card border border-line-strong">
      <header className="flex items-start gap-3 border-b border-line px-4 py-3">
        <AgentAvatar letter={card.subtitle.startsWith('Lexy') ? 'L' : 'C'} />
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="text-sm font-semibold text-ink">
            {card.agent_name}
          </h3>
          <p className="text-label text-ink-secondary">{card.subtitle}</p>
        </div>
        <Tag tone={card.status === 'live' ? 'positive' : 'neutral'}>{STATUS_WORD[card.status]}</Tag>
      </header>
      {card.questions.length > 0 && (
        <div className="px-4 py-3">
          <ol className="space-y-1.5">
            {card.questions.map((q, i) => (
              <li key={q.id ?? i} className="flex gap-3 text-sm text-ink">
                <span aria-hidden="true" className="w-4 shrink-0 text-right tabular-nums text-ink-tertiary">
                  {i + 1}
                </span>
                <span className="min-w-0 [overflow-wrap:anywhere]">{q.text}</span>
              </li>
            ))}
          </ol>
          {more > 0 && <p className="mt-2 text-label text-ink-secondary">{HIKU_COPY.moreQuestions(more, card.more_topics ?? [])}</p>}
        </div>
      )}
      <footer className="flex flex-wrap gap-2 border-t border-line bg-surface-secondary px-4 py-3">
        <Link to="/roles" className={buttonClass('secondary', 'sm')}>
          {HIKU_COPY.reviewAll(card.question_count)}
        </Link>
        <button type="button" className={buttonClass('secondary', 'sm')} onClick={() => onPrefill(HIKU_COPY.changeOpener)}>
          {HIKU_COPY.changeOpener}
        </button>
      </footer>
    </section>
  );
}
