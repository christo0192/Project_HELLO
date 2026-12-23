/**
 * The document's actions (shared by the card and its dialog): the one fetch of the page, the three downloads, and the
 * words they say. See DocumentCard.tsx for how they behave and lib/hiku/document.ts for why the page is only ever drawn in
 * a sandboxed frame without scripts.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button, ButtonSpinner } from '../../design';
import { api } from '../../../api';
import { ApiError } from '../../../lib/api-client';
import {
  documentFileName,
  documentToPng,
  parseDocumentPayload,
  PngTooLongError,
  PngUnsupportedError,
  printDocument,
  saveFile,
  type DocumentCardData,
  type DocumentPayload,
} from '../../../lib/hiku/document';
import { HIKU_DOCUMENT_COPY } from '../../../lib/hiku/document-copy';

const HINT_KEY = 'hiku.document.pdfHintSeen';

function hintSeen(): boolean {
  try {
    return window.localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function rememberHint(): void {
  try {
    window.localStorage.setItem(HINT_KEY, '1');
  } catch {
    // A browser that keeps nothing shows the sentence each time: harmless.
  }
}

type Busy = 'load' | 'pdf' | 'png' | null;

export interface DocumentActions {
  payload: DocumentPayload | null;
  busy: Busy;
  problem: string | null;
  pngBlocked: boolean;
  /** The "choose Save as PDF" sentence is still due: no PDF has been asked for in this browser yet (shown in the dialog). */
  showPdfHint: boolean;
  /** This card's PDF was just asked for for the first time in this browser: the sentence shows on the card too. */
  pdfHintNow: boolean;
  /** Clears a message left by an earlier action (opening starts clean). */
  clearProblem: () => void;
  load: () => Promise<DocumentPayload | null>;
  pdf: () => Promise<void>;
  png: () => Promise<void>;
  html: () => Promise<void>;
}

/** The fetch and the three downloads of one document, shared by the card and its dialog. */
export function useDocumentActions(card: DocumentCardData): DocumentActions {
  const [payload, setPayload] = useState<DocumentPayload | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pngBlocked, setPngBlocked] = useState(false);
  const [hintNow, setHintNow] = useState(false);
  const [, refresh] = useState(0);
  // A ref, not the state: a second click in the same moment sees the first one's busy at once (state is one render behind).
  const busyRef = useRef<Busy>(null);
  const inflight = useRef<Promise<DocumentPayload | null> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback((): Promise<DocumentPayload | null> => {
    if (payload) return Promise.resolve(payload);
    if (inflight.current) return inflight.current;
    const run = (async () => {
      try {
        const answer = await api.hikuDocument(card.documentId, card.version);
        const parsed = parseDocumentPayload(answer);
        if (!parsed) throw new Error('bad_document');
        if (mounted.current) setPayload(parsed);
        return parsed;
      } catch (error) {
        if (mounted.current) setProblem(error instanceof ApiError && error.status === 404 ? HIKU_DOCUMENT_COPY.unavailable : HIKU_DOCUMENT_COPY.loadFailed);
        return null;
      } finally {
        inflight.current = null;
      }
    })();
    inflight.current = run;
    return run;
  }, [card.documentId, card.version, payload]);

  const guarded = useCallback(
    async (kind: Exclude<Busy, null>, work: (doc: DocumentPayload) => Promise<void>) => {
      if (busyRef.current) return;
      busyRef.current = kind;
      setBusy(kind);
      setProblem(null);
      try {
        const doc = await load();
        if (doc) await work(doc);
      } finally {
        busyRef.current = null;
        if (mounted.current) setBusy(null);
      }
    },
    [load],
  );

  const pdf = useCallback(
    () =>
      guarded('pdf', async (doc) => {
        // The first PDF in this browser: say what to choose (once per browser, not once per card), and remember it.
        if (!hintSeen()) setHintNow(true);
        rememberHint();
        refresh((n) => n + 1);
        try {
          await printDocument(doc.html, HIKU_DOCUMENT_COPY.printFrame(doc.title));
        } catch {
          if (mounted.current) setProblem(HIKU_DOCUMENT_COPY.pdfFailed);
        }
      }),
    [guarded],
  );

  const png = useCallback(
    () =>
      guarded('png', async (doc) => {
        try {
          saveFile(await documentToPng(doc), documentFileName(doc.title, doc.version, 'png'));
        } catch (error) {
          if (!mounted.current) return;
          if (error instanceof PngTooLongError) setProblem(HIKU_DOCUMENT_COPY.pngTooLong);
          else if (error instanceof PngUnsupportedError) setPngBlocked(true);
          else setProblem(HIKU_DOCUMENT_COPY.loadFailed);
        }
      }),
    [guarded],
  );

  // application/octet-stream: the browser saves the file instead of opening it as a page on this app's address.
  const html = useCallback(
    () => guarded('load', async (doc) => saveFile(new Blob([doc.html], { type: 'application/octet-stream' }), documentFileName(doc.title, doc.version, 'html'))),
    [guarded],
  );

  const clearProblem = useCallback(() => setProblem(null), []);

  return { payload, busy, problem, pngBlocked, showPdfHint: !hintSeen(), pdfHintNow: hintNow, clearProblem, load, pdf, png, html };
}

/** The three download buttons, in the card and in the dialog. */
export function DownloadButtons({ actions, describedBy }: { actions: DocumentActions; describedBy: string }) {
  const { busy } = actions;
  const reasonId = useId();
  return (
    <>
      <Button size="sm" aria-disabled={busy === 'pdf' || undefined} aria-busy={busy === 'pdf' || undefined} aria-describedby={describedBy} icon={busy === 'pdf' ? <ButtonSpinner /> : undefined} onClick={() => void actions.pdf()}>
        {HIKU_DOCUMENT_COPY.downloadPdf}
      </Button>
      <Button
        size="sm"
        disabled={actions.pngBlocked}
        aria-disabled={busy === 'png' || undefined}
        aria-busy={busy === 'png' || undefined}
        aria-describedby={actions.pngBlocked ? `${describedBy} ${reasonId}` : describedBy}
        icon={busy === 'png' ? <ButtonSpinner /> : undefined}
        onClick={() => void actions.png()}
      >
        {HIKU_DOCUMENT_COPY.downloadPng}
      </Button>
      <Button size="sm" aria-disabled={busy === 'load' || undefined} aria-busy={busy === 'load' || undefined} aria-describedby={describedBy} icon={busy === 'load' ? <ButtonSpinner /> : undefined} onClick={() => void actions.html()}>
        {HIKU_DOCUMENT_COPY.downloadHtml}
      </Button>
      {actions.pngBlocked && (
        <p id={reasonId} className="basis-full text-label text-ink-secondary">
          {HIKU_DOCUMENT_COPY.pngUnavailable}
        </p>
      )}
    </>
  );
}

/** What the buttons have to say: a failure or a hint, in one live region that exists before it gains words. */
export function DocumentStatus({ actions, beforeFirstPdf = false }: { actions: DocumentActions; beforeFirstPdf?: boolean }) {
  const text = actions.problem ?? (actions.busy === 'png' ? HIKU_DOCUMENT_COPY.pngBusy : null);
  // The dialog says it before the first PDF; a card only after that card's own first PDF request (so a chat of cards says it once).
  const hint = actions.pdfHintNow || (beforeFirstPdf && actions.showPdfHint);
  return (
    <div role="status" aria-live="polite" className="min-h-0">
      {text && <p className="text-label text-ink [overflow-wrap:anywhere]">{text}</p>}
      {hint && <p className="text-label text-ink-secondary">{HIKU_DOCUMENT_COPY.pdfHint}</p>}
    </div>
  );
}
