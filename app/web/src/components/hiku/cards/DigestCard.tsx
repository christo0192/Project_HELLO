/**
 * The morning digest (S7, digest.ts): the words are the message body the server wrote ("Today so far:
 * ... Ask me for details."), the card carries the counts. When the body is exactly the server's fixed
 * wording for these counts (copy.ts `HIKU_DIGEST_TEXT`), each item is drawn on its own line with an icon
 * and its count set apart, the words still the body's; anything else shows the body as it came. Nothing
 * here is told by colour alone: every item is a sentence.
 */
import type { ReactNode } from 'react';
import { HIKU_COPY, HIKU_DIGEST_TEXT } from '../../../lib/hiku/copy';
import type { HikuDigestCard, HikuDigestCode } from '../../../lib/hiku/types';

/** The server's sentence for one item (report-messages.ts `digestBody`). */
export function digestSentence(code: HikuDigestCode, count: number): string {
  return HIKU_DIGEST_TEXT.items[code].replace('{n}', String(count));
}

/** The body the server writes for these items, word for word. */
export function digestBodyFor(card: HikuDigestCard): string {
  return [HIKU_DIGEST_TEXT.opening, ...card.items.map((i) => digestSentence(i.code, i.count)), HIKU_DIGEST_TEXT.closing].join(' ');
}

const ICON_PATHS: Record<HikuDigestCode, ReactNode> = {
  // A stop sign: calling is halted.
  dialler_halted: (
    <>
      <path d="M8.5 3h7L21 8.5v7L15.5 21h-7L3 15.5v-7z" />
      <path d="M10 9v6M14 9v6" />
    </>
  ),
  // A warning triangle: operations failed.
  ashby_operations_failed: (
    <>
      <path d="M12 4 21 20H3z" />
      <path d="M12 10v4M12 17h.01" />
    </>
  ),
  // A clock: callbacks are overdue.
  appointments_overdue: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  // A question in a circle: an unclear outcome.
  hiku_actions_unresolved: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.6" />
      <path d="M12 17h.01" />
    </>
  ),
};

function ItemIcon({ code }: { code: HikuDigestCode }) {
  return (
    <svg viewBox="0 0 24 24" className="mt-1 h-4 w-4 shrink-0 text-ink-secondary" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON_PATHS[code]}
    </svg>
  );
}

/** The sentence with its leading count set apart (the words unchanged). */
function ItemText({ code, count }: { code: HikuDigestCode; count: number }) {
  const sentence = digestSentence(code, count);
  const lead = `${count} `;
  if (!HIKU_DIGEST_TEXT.items[code].startsWith('{n} ') || !sentence.startsWith(lead)) return <>{sentence}</>;
  return (
    <>
      <strong className="font-semibold tabular-nums">{count}</strong> {sentence.slice(lead.length)}
    </>
  );
}

export function DigestCard({ card, body }: { card: HikuDigestCard; body: string | null }) {
  const text = body?.trim() ?? '';
  if (text !== digestBodyFor(card)) {
    return (
      <div data-hiku-card="digest" className="rounded-control border border-line-strong bg-surface-secondary px-3.5 py-2.5 text-sm leading-6 text-ink">
        {text || HIKU_COPY.unknownCard}
      </div>
    );
  }
  return (
    <div data-hiku-card="digest" className="space-y-2 rounded-card border border-line-strong px-4 py-3 text-sm leading-6 text-ink">
      <p className="font-medium">{HIKU_DIGEST_TEXT.opening}</p>
      <ul className="space-y-1.5">
        {card.items.map((item) => (
          <li key={item.code} className="flex items-start gap-2">
            <ItemIcon code={item.code} />
            <span className="min-w-0">
              <ItemText code={item.code} count={item.count} />
            </span>
          </li>
        ))}
      </ul>
      <p className="text-ink-secondary">{HIKU_DIGEST_TEXT.closing}</p>
    </div>
  );
}
