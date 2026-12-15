/**
 * Ask Hiku (M047 S7): the print view of a stored report, at `/ask-hiku/reports/:reportId/print`. It is in
 * the Ask Hiku chunk (re-exported by AskHikuPage.tsx) and behind the same gate, outside the app shell, so
 * the printout has no navigation, sidebar or header: only the report.
 *
 * Built only from the print export's data (`GET /api/hiku/reports/:id/export?format=print`, plain data, no
 * HTML; the API audits each read): the title, the scope line, the "Prepared by HIKU on ..." line, each block
 * (heading, clock note, as-of line, table) and the footer sentence, all the server's words (R33). Text
 * only, ink on white paper. A block is kept with its heading across a page break. The Print button calls
 * `window.print()`; it and the way back are hidden in the printout.
 *
 * The data is read ONCE per visit (not through the query cache: every read is an audited export, so no
 * refetch on focus). 404 (reports switched off, or not this person's report) and other failures are said
 * in plain words. Before the report is there (loading, or a failure) the page still has a heading
 * ("Report") and a line of text. A report kind this page does not know is still drawn (it is never shown).
 */
import { useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api } from '../api';
import { Button, InlineNotice, Skeleton, buttonClass } from '../components/design';
import { ReportBlockView } from '../components/hiku/cards/ReportBlocks';
import { ApiError } from '../lib/api-client';
import { parseReportPrint } from '../lib/hiku/cards';
import { HIKU_COPY } from '../lib/hiku/copy';
import type { HikuReportPrint } from '../lib/hiku/types';

type Load = { state: 'loading' } | { state: 'ready'; print: HikuReportPrint } | { state: 'error'; text: string; retry: boolean };

/** Where "Back to Ask Hiku" goes: the chat the print view was opened from, else the Ask Hiku home. */
function backTarget(state: unknown): string {
  const from = typeof state === 'object' && state !== null ? (state as { from?: unknown }).from : null;
  return typeof from === 'string' && /^\/ask-hiku(\/[A-Za-z0-9-]+)?$/.test(from) ? from : '/ask-hiku';
}

export function AskHikuReportPrintPage() {
  const { reportId = '' } = useParams();
  const location = useLocation();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoad({ state: 'loading' });
    api
      .hikuReportPrint(reportId, controller.signal)
      .then((answer) => {
        if (controller.signal.aborted) return;
        const print = parseReportPrint(answer?.print);
        setLoad(print ? { state: 'ready', print } : { state: 'error', text: HIKU_COPY.reportLoadFailed, retry: true });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const gone = error instanceof ApiError && error.status === 404;
        setLoad({ state: 'error', text: gone ? HIKU_COPY.reportUnavailable : HIKU_COPY.reportLoadFailed, retry: !gone });
      });
    return () => controller.abort();
  }, [reportId, attempt]);

  // The printout's own header shows the document title: the report's, while it is open.
  const title = load.state === 'ready' ? load.print.title : null;
  useEffect(() => {
    if (!title) return undefined;
    const before = document.title;
    document.title = title;
    return () => {
      document.title = before;
    };
  }, [title]);

  return (
    <main className="min-h-screen bg-paper text-ink">
      <div className="mx-auto w-full max-w-[760px] px-5 py-6 sm:px-8 print:max-w-none print:p-0">
        <nav aria-label="Report actions" className="mb-6 flex flex-wrap items-center gap-2 print:hidden">
          <Link to={backTarget(location.state)} className={buttonClass('secondary', 'sm')}>
            {HIKU_COPY.backToAskHiku}
          </Link>
          {load.state === 'ready' && (
            <Button variant="primary" size="sm" onClick={() => window.print()}>
              {HIKU_COPY.print}
            </Button>
          )}
        </nav>

        {load.state !== 'ready' && (
          <h1 className="mb-3 text-title text-ink">{HIKU_COPY.reportHeading}</h1>
        )}

        {load.state === 'loading' && (
          <div aria-busy="true" className="space-y-4">
            <p className="text-sm text-ink-secondary">{HIKU_COPY.reportLoading}</p>
            <Skeleton height={28} width="70%" />
            <Skeleton height={16} width="40%" />
            <Skeleton height={160} />
          </div>
        )}

        {load.state === 'error' && (
          <InlineNotice
            tone={load.retry ? 'danger' : 'neutral'}
            role="alert"
            action={
              load.retry ? (
                <button
                  type="button"
                  onClick={() => setAttempt((n) => n + 1)}
                  className="text-label font-medium text-ink underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                >
                  {HIKU_COPY.retry}
                </button>
              ) : undefined
            }
          >
            {load.text}
          </InlineNotice>
        )}

        {load.state === 'ready' && (
          <article aria-labelledby="hiku-report-title" className="space-y-6 print:[&_*]:text-ink">
            <header className="space-y-1 break-after-avoid">
              <h1 id="hiku-report-title" className="text-title text-ink">
                {load.print.title}
              </h1>
              <p className="text-sm text-ink [overflow-wrap:anywhere]">{load.print.scope}</p>
              {load.print.lines.map((line, i) => (
                <p key={i} className="text-label text-ink-secondary">
                  {line}
                </p>
              ))}
            </header>
            {load.print.blocks.map((block, i) => (
              <ReportBlockView key={`${block.heading}-${i}`} block={block} headingLevel={2} />
            ))}
            <footer className="break-inside-avoid border-t border-line pt-3 text-label text-ink-secondary">{load.print.footer}</footer>
          </article>
        )}
      </div>
    </main>
  );
}
