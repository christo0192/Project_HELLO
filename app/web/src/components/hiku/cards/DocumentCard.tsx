/**
 * The document card (`document`, lib/hiku/document.ts): a page Hiku designed. It shows the title, the one-line summary,
 * the page kind and the version, and four real buttons: Open (a large dialog with the page at a readable size),
 * Download PDF, Download PNG and Download HTML. The page itself is fetched from the API only when a button needs it, and
 * is drawn only inside a sandboxed frame without scripts (DocumentDialog.tsx); see lib/hiku/document.ts for why.
 *
 * Each button shows busy WITHOUT becoming disabled (`aria-disabled`, so keyboard focus stays on it), and a failure
 * is said in plain words next to the buttons in a live region. The PNG button turns itself off, with the reason shown,
 * once this browser has shown it cannot make the picture. The first time the PDF button is used a sentence says to
 * choose "Save as PDF" in the print window.
 */
import { useId, useRef, useState, type RefObject } from 'react';
import { Button, InlineNotice } from '../../design';
import { parseDocumentCard, type DocumentCardData } from '../../../lib/hiku/document';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import { HIKU_DOCUMENT_COPY } from '../../../lib/hiku/document-copy';
import { DocumentStatus, DownloadButtons, useDocumentActions } from './DocumentActions';
import { DocumentDialog } from './DocumentDialog';

export function DocumentCard({ card }: { card: DocumentCardData }) {
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const openRef: RefObject<HTMLButtonElement | null> = useRef<HTMLButtonElement | null>(null);
  const actions = useDocumentActions(card);

  const openIt = () => {
    actions.clearProblem();
    setOpen(true);
    void actions.load();
  };

  return (
    <section role="region" aria-labelledby={headingId} data-hiku-card="document" data-hiku-document-page={card.page} className="overflow-hidden rounded-card border border-line-strong">
      <header className="border-b border-line px-4 py-3">
        <h3 id={headingId} className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">
          {card.title}
        </h3>
        <p className="text-label text-ink-secondary [overflow-wrap:anywhere]">{card.summary}</p>
        <p className="text-label text-ink-secondary">
          {HIKU_DOCUMENT_COPY.docKind[card.page]} · {HIKU_DOCUMENT_COPY.version(card.version)}
        </p>
      </header>
      <footer className="space-y-2 border-t border-line bg-surface-secondary px-4 py-3" role="group" aria-label={HIKU_DOCUMENT_COPY.actions}>
        <div className="flex flex-wrap gap-2">
          <Button ref={openRef} size="sm" variant="primary" aria-describedby={headingId} aria-haspopup="dialog" onClick={openIt}>
            {HIKU_DOCUMENT_COPY.open}
          </Button>
          <DownloadButtons actions={actions} describedBy={headingId} />
        </div>
        <DocumentStatus actions={actions} />
      </footer>
      <DocumentDialog open={open} onClose={() => setOpen(false)} card={card} actions={actions} returnFocusRef={openRef} />
    </section>
  );
}

/** The mount in the message list: the card checked in full, or the neutral notice the other cards fall back to. */
export function DocumentCardView({ card, body }: { card: unknown; body: string | null }) {
  const parsed = parseDocumentCard(card);
  if (!parsed) return <InlineNotice tone="neutral" role="none">{body?.trim() || HIKU_COPY.unknownCard}</InlineNotice>;
  return <DocumentCard card={parsed} />;
}
