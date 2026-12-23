/**
 * Bot knowledge (M057): the empty state's starters. Each is a button (Tab, Enter, Space) that opens the
 * editor with its heading and the candidate's question filled and the text EMPTY: the page never invents
 * an answer.
 */
import type { KnowledgeHeading } from '../../lib/bot-knowledge-types';
import { COPY, HEADING_LABELS, STARTERS } from './botKnowledgeCopy';

export function KnowledgeStarterCards({ onPick }: { onPick: (starter: { question: string; heading: KnowledgeHeading }, opener: HTMLElement) => void }) {
  return (
    <div className="space-y-4" data-bk-starters="">
      <p className="max-w-prose text-pretty text-sm text-ink-secondary">{COPY.emptyIntro}</p>
      <ul className="grid gap-3 sm:grid-cols-2" aria-label="Starting points">
        {STARTERS.map((s) => (
          <li key={s.question} className="min-w-0">
            <button
              type="button"
              onClick={(e) => onPick(s, e.currentTarget)}
              className="glass-sunken flex h-full w-full min-w-0 flex-col items-start gap-1 rounded-control border border-transparent p-4 text-left transition-colors duration-hover hover:border-[var(--control)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
            >
              <span className="break-words text-sm font-medium text-ink [overflow-wrap:anywhere]">{s.question}</span>
              <span className="text-label text-ink-tertiary">{HEADING_LABELS[s.heading]}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
