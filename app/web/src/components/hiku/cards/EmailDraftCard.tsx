/**
 * Ask Hiku's e-mail draft card (R71 ruling 8): a draft to one candidate with Copy and Open in Ashby.
 * Nothing is sent from here; the last line says so, word for word as the server wrote it. The link is drawn
 * only for Ashby's own app host.
 */
import { useState } from 'react';
import { buttonClass } from '../../design';

export interface HikuEmailDraftCard {
  type: 'email_draft';
  candidate_name: string;
  subject: string;
  body: string;
  profile_url: string | null;
  last_line: string;
}

const str = (v: unknown): v is string => typeof v === 'string';

/** The card, checked in full; null when it cannot be drawn. */
export function parseEmailDraftCard(raw: unknown): HikuEmailDraftCard | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== 'email_draft' || !str(r.candidate_name) || !str(r.subject) || !str(r.body) || !str(r.last_line)) return null;
  if (r.subject.length > 200 || r.body.length > 4_000) return null;
  let url: string | null = null;
  if (str(r.profile_url)) {
    try {
      const u = new URL(r.profile_url);
      if (u.protocol === 'https:' && u.hostname === 'app.ashbyhq.com') url = u.toString();
    } catch {
      url = null;
    }
  }
  return { type: 'email_draft', candidate_name: r.candidate_name, subject: r.subject, body: r.body, profile_url: url, last_line: r.last_line };
}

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
