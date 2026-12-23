/**
 * The large dialog a document opens in. It runs on `useModal` like Dialog and SlideOver (focus onto the panel on open,
 * focus returned to the Open button, the Tab trap, scroll lock, Escape), only wider: a page has to be shown at a size
 * a person can read. The page is drawn ONLY inside an iframe built with `srcdoc` and the empty sandbox
 * (DOCUMENT_SANDBOX.preview: no scripts, no forms, no popups, no same-origin access). It is scaled down to fit a narrow
 * screen (never below half size: past that the box scrolls sideways), and its box scrolls when the page is taller than
 * the window. Nothing about the document is put into this page's own DOM, into innerHTML or into a URL.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useModal } from '../../design/useModal';
import { cx } from '../../design/cx';
import { DOCUMENT_REFERRER_POLICY, DOCUMENT_SANDBOX, pageBoxOf, type DocumentCardData } from '../../../lib/hiku/document';
import { HIKU_DOCUMENT_COPY } from '../../../lib/hiku/document-copy';
import { DocumentStatus, DownloadButtons, type DocumentActions } from './DocumentActions';

/** How far a page may be shrunk to fit: below this the box scrolls sideways instead. */
const MIN_SCALE = 0.5;

function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

function Preview({ html, title, page, widthPx, heightPx }: { html: string; title: string; page: DocumentCardData['page']; widthPx: number; heightPx: number }) {
  const box = useRef<HTMLDivElement>(null);
  const available = useWidth(box);
  const scale = available > 0 ? Math.max(MIN_SCALE, Math.min(1, available / widthPx)) : 1;
  // The keyboard stops on this box, never inside the frame: a key pressed in a frame goes to the frame's own document, so
  // Escape (the dialog listens on this page) would not close the dialog from there. The arrow keys scroll the box.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const el = box.current;
    if (!el) return;
    const line = 48;
    const keys: Record<string, [number, number]> = {
      ArrowDown: [0, line], ArrowUp: [0, -line], ArrowRight: [line, 0], ArrowLeft: [-line, 0],
      PageDown: [0, el.clientHeight * 0.9], PageUp: [0, -el.clientHeight * 0.9],
    };
    if (event.key === 'Home' || event.key === 'End') {
      el.scrollTo({ top: event.key === 'Home' ? 0 : el.scrollHeight });
      event.preventDefault();
    } else if (keys[event.key]) {
      el.scrollBy({ left: keys[event.key][0], top: keys[event.key][1] });
      event.preventDefault();
    }
  };
  return (
    <div ref={box} data-hiku-document-preview={page} onKeyDown={onKeyDown} className="max-h-[65vh] overflow-auto rounded-card border border-line bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink" tabIndex={0} role="region" aria-label={HIKU_DOCUMENT_COPY.previewRegion}>
      <div style={{ width: widthPx * scale, height: heightPx * scale }}>
        <iframe
          title={HIKU_DOCUMENT_COPY.previewFrame(title)}
          sandbox={DOCUMENT_SANDBOX.preview}
          referrerPolicy={DOCUMENT_REFERRER_POLICY}
          tabIndex={-1}
          srcDoc={html}
          // The frame keeps the page's own size; the scale only shrinks how it is drawn.
          style={{ width: widthPx, height: heightPx, border: 0, background: 'white', transform: `scale(${scale})`, transformOrigin: '0 0' }}
        />
      </div>
    </div>
  );
}

export function DocumentDialog({
  open,
  onClose,
  card,
  actions,
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  card: DocumentCardData;
  actions: DocumentActions;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const panelRef = useModal({ open, onClose, returnFocusRef });
  if (!open) return null;
  const titleId = `hiku-doc-${card.documentId}-title`;
  const descId = `hiku-doc-${card.documentId}-desc`;
  const box = pageBoxOf(card.page, card.widthPx, card.heightPx);
  const payload = actions.payload;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-3 sm:p-6" style={{ margin: 0 }}>
      <div aria-hidden="true" onClick={onClose} className="absolute inset-0 cursor-default bg-ink/40" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className={cx('dialog-panel glass-modal relative z-10 flex max-h-full w-full min-w-0 max-w-5xl flex-col gap-3', 'overflow-y-auto overscroll-contain p-4 outline-none sm:p-6')}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 pt-1">
            <h2 id={titleId} className="break-words text-section leading-6 text-ink">
              {card.title}
            </h2>
            <p id={descId} className="mt-1 text-label text-ink-secondary [overflow-wrap:anywhere]">
              {card.summary}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={HIKU_DOCUMENT_COPY.close}
            className="-mr-1.5 -mt-1 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control text-ink-tertiary transition-colors duration-hover hover:bg-ink/[0.06] hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true" className="h-[18px] w-[18px]">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={HIKU_DOCUMENT_COPY.actions}>
          <DownloadButtons actions={actions} describedBy={titleId} />
        </div>
        <DocumentStatus actions={actions} beforeFirstPdf />
        {payload ? (
          <Preview html={payload.html} title={card.title} page={card.page} widthPx={box.width} heightPx={box.height} />
        ) : (
          <p role="status" className="py-10 text-center text-sm text-ink-secondary">
            {actions.problem ?? HIKU_DOCUMENT_COPY.loading}
          </p>
        )}
        <p className="text-label text-ink-secondary">{HIKU_DOCUMENT_COPY.shownSafely}</p>
      </div>
    </div>
  );
}
