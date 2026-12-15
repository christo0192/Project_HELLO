/**
 * Ask Hiku's e-mail draft card (R71 ruling 8): a draft to one candidate with Copy and Open in Ashby.
 * Nothing is sent from here; the last line says so, word for word as the server wrote it. The link is drawn
 * only for Ashby's own app host.
 */
import { useState } from 'react';
import { buttonClass } from '../../design';
import type { HikuEmailDraftCard } from '../../../lib/hiku/email-draft';

export function EmailDraftCard({ card }: { card: HikuEmailDraftCard }) {
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle');
  async function copy() {
    try {
      await navigator.clipboard.writeText(`Subject: ${card.subject}\n\n${card.body}`);
      setCopied('done');
    } catch {
      setCopied('failed');
    }
  }
  return (
    <div data-hiku-card="email_draft" className="space-y-2 rounded-card border border-line-strong px-4 py-3 text-sm leading-6 text-ink">
      <p className="font-medium">E-mail draft to {card.candidate_name}</p>
      <p>
        <span className="text-ink-secondary">Subject: </span>
        {card.subject}
      </p>
      <p className="whitespace-pre-wrap break-words rounded-control bg-surface-secondary px-3 py-2">{card.body}</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonClass('secondary', 'sm')} onClick={() => void copy()}>
          Copy
        </button>
        {card.profile_url ? (
          <a className={buttonClass('secondary', 'sm')} href={card.profile_url} target="_blank" rel="noopener noreferrer">
            Open in Ashby
          </a>
        ) : null}
        <span role="status" aria-live="polite" className="text-ink-secondary">
          {copied === 'done' ? 'Copied.' : copied === 'failed' ? 'Could not copy. Select the text and copy it.' : ''}
        </span>
      </div>
      <p className="text-ink-secondary">{card.last_line}</p>
    </div>
  );
}
