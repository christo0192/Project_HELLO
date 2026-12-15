/**
 * The report card (S7, reports.ts `buildReportCard`): the title, the scope line, then each block with its
 * heading, clock note, as-of line and table (ReportBlocks.tsx). Every word on it is the server's (R33).
 *
 * "Download CSV" fetches the stored report as CSV with the signed-in token (the API audits the export) and
 * saves it under the server's file name, made safe (`safeCsvName`); it shows busy while it runs WITHOUT
 * becoming disabled (`aria-disabled`, so keyboard focus stays on it) and says why when it fails (404: the
 * report is not available to this person or reports are switched off). Both buttons are described by
 * the card's title. "Print view" opens the print view
 * (`/ask-hiku/reports/:id/print`) of the same stored report. Each button shows only when the card's
 * `exports` offers its format.
 */
import { useId, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Button, ButtonSpinner, InlineNotice, buttonClass } from '../../design';
import { api } from '../../../api';
import { ApiError } from '../../../lib/api-client';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import type { HikuReportCard } from '../../../lib/hiku/types';
import { ReportBlockView } from './ReportBlocks';

/** The print view of a report (inside the Ask Hiku routes). */
export function reportPrintPath(reportId: string): string {
  return `/ask-hiku/reports/${encodeURIComponent(reportId)}/print`;
}

/**
 * The name a download is saved under: the server's, without control or bidi characters, `:`, slashes or
 * leading dots, ending in `.csv`; the fallback when nothing usable is left.
 */
export function safeCsvName(name: string | null, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = (name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069:/\\]/g, '').trim().replace(/^\.+/, '');
  if (!cleaned) return fallback;
  return /\.csv$/i.test(cleaned) ? cleaned : `${cleaned}.csv`;
}

/** Save a Blob under a file name (the browser's download). The URL lives a minute: some browsers read it late. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The sentence for a failed CSV download. */
export function downloadErrorText(error: unknown): string {
  return error instanceof ApiError && error.status === 404 ? HIKU_COPY.reportUnavailable : HIKU_COPY.downloadFailed;
}

export function ReportCard({ card }: { card: HikuReportCard }) {
  const headingId = useId();
  const location = useLocation();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const csv = card.exports.includes('csv');
  const print = card.exports.includes('print');

  const download = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const file = await api.hikuReportCsv(card.report_id);
      saveBlob(file.blob, safeCsvName(file.filename, `hiku-report-${card.report_id}.csv`));
    } catch (error) {
      setProblem(downloadErrorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section role="region" aria-labelledby={headingId} data-hiku-card="report" className="overflow-hidden rounded-card border border-line-strong">
      <header className="border-b border-line px-4 py-3">
        <h3 id={headingId} className="text-sm font-semibold text-ink">
          {card.title}
        </h3>
        <p className="text-label text-ink-secondary [overflow-wrap:anywhere]">{card.scope}</p>
      </header>
      <div className="space-y-5 px-4 py-3">
        {card.blocks.map((block, i) => (
          <ReportBlockView key={`${block.heading}-${i}`} block={block} headingLevel={4} />
        ))}
      </div>
      {(csv || print) && (
        <footer className="space-y-2 border-t border-line bg-surface-secondary px-4 py-3">
          <div className="flex flex-wrap gap-2">
            {csv && (
              <Button
                size="sm"
                aria-disabled={busy || undefined}
                aria-busy={busy || undefined}
                aria-describedby={headingId}
                icon={busy ? <ButtonSpinner /> : undefined}
                onClick={() => void download()}
              >
                {HIKU_COPY.downloadCsv}
              </Button>
            )}
            {print && (
              <Link
                to={reportPrintPath(card.report_id)}
                state={{ from: location.pathname }}
                aria-describedby={headingId}
                className={buttonClass('secondary', 'sm')}
              >
                {HIKU_COPY.printView}
              </Link>
            )}
          </div>
          {problem && (
            <InlineNotice tone="danger" role="alert">
              {problem}
            </InlineNotice>
          )}
        </footer>
      )}
    </section>
  );
}
