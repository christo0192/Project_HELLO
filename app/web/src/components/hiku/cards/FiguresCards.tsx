/**
 * The report card (design 6.2) and the morning digest card (design 7): numbers from the stored report
 * data only (never model text), drawn with the kit's `MetricStrip` and `ProportionBar`.
 *
 * The report offers "Download CSV" (the stored data, `GET /api/hiku/reports/:id/csv`, audited by the API)
 * and "Print". The print view (`/ask-hiku/reports/:id/print`) belongs to the reports slice and does not
 * exist yet, so Print is shown off with "Coming soon".
 */
import { useId, useState } from 'react';
import { Button, InlineNotice, MetricStrip, ProportionBar } from '../../design';
import { api } from '../../../api';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import { istDateTime } from '../../../lib/hiku/format';
import type { HikuDigestCard, HikuReportCard } from '../../../lib/hiku/types';

type Figures = Pick<HikuReportCard, 'metrics' | 'proportions'>;

function FiguresBody({ title, figures }: { title: string; figures: Figures }) {
  return (
    <div className="space-y-3 px-4 py-3">
      {figures.metrics.length > 0 && (
        <MetricStrip
          label={title}
          hideLabel
          headingLevel={4}
          size="compact"
          items={figures.metrics.map((m) => ({ key: m.key, label: m.label, value: m.value, context: m.context ?? undefined }))}
        />
      )}
      {figures.proportions && figures.proportions.length > 0 && (
        <div className="space-y-1.5">
          {figures.proportions.map((p) => (
            <ProportionBar key={p.key} label={p.label} value={p.value} total={p.total} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Save a Blob under a file name (the browser's download). */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function ReportCard({ card }: { card: HikuReportCard }) {
  const headingId = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const download = async () => {
    setBusy(true);
    setFailed(false);
    try {
      saveBlob(await api.hikuReportCsv(card.report_id), `hiku-report-${card.report_id}.csv`);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby={headingId} data-hiku-card="report" className="overflow-hidden rounded-card border border-line-strong">
      <header className="border-b border-line px-4 py-3">
        <h3 id={headingId} className="text-sm font-semibold text-ink">
          {card.title}
        </h3>
        <p className="text-label text-ink-secondary">
          {card.range_label}
          {card.data_as_of && ` · data as of ${istDateTime(card.data_as_of)} IST`}
        </p>
      </header>
      <FiguresBody title={card.title} figures={card} />
      <footer className="space-y-2 border-t border-line bg-surface-secondary px-4 py-3">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" loading={busy} onClick={() => void download()}>
            {HIKU_COPY.downloadCsv}
          </Button>
          <Button size="sm" disabled title={HIKU_COPY.comingSoon}>
            {HIKU_COPY.print}
            <span className="sr-only"> ({HIKU_COPY.comingSoon})</span>
          </Button>
        </div>
        {failed && (
          <InlineNotice tone="danger" role="alert">
            {HIKU_COPY.downloadFailed}
          </InlineNotice>
        )}
      </footer>
    </section>
  );
}

export function DigestCard({ card }: { card: HikuDigestCard }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} data-hiku-card="digest" className="overflow-hidden rounded-card border border-line-strong">
      <header className="border-b border-line px-4 py-3">
        <h3 id={headingId} className="text-sm font-semibold text-ink">
          {card.date_label}
        </h3>
      </header>
      <FiguresBody title={card.date_label} figures={card} />
    </section>
  );
}
