/**
 * The generic report card (ready-made reports, `table_report`, lib/hiku/table-report.ts): the title, ONE line
 * for the period, scope and when it was read, then each table as a real table (a caption, column headers with
 * scope="col", the first column as row headers, counts and shares right-aligned in tabular figures, zero shown
 * as 0, a dash where a share has no base, "n/a" where a count could not be read), then the footnotes as plain
 * text. Every word is the server's. On a narrow screen a table scrolls sideways inside its own box rather than
 * squeezing its figures; the box takes focus so the keyboard can scroll it.
 */
import { useId } from 'react';
import { cx } from '../../design/cx';
import { tableCellText, type TableReportCardData, type TableReportTable } from '../../../lib/hiku/table-report';

function ReportTable({ table }: { table: TableReportTable }) {
  const id = useId();
  return (
    <div className="space-y-1.5 break-inside-avoid">
      <h4 id={`${id}-title`} className="text-sm font-semibold text-ink">
        {table.title}
      </h4>
      {/* The box scrolls on a narrow screen; it is focusable only so a keyboard user can scroll it. */}
      <div role="region" aria-labelledby={`${id}-title`} tabIndex={0} className="overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-ink">
        <table className="w-full border-collapse text-sm tabular-nums">
          <caption className="sr-only">{table.title}</caption>
          <thead>
            <tr className="border-b border-line-strong">
              {table.columns.map((column, k) => (
                <th
                  key={`${column.label}-${k}`}
                  scope="col"
                  className={cx('py-1.5 text-label font-medium text-ink-secondary', k === 0 ? 'pr-4' : 'pl-4', column.align === 'right' ? 'text-right' : 'text-left')}
                >
                  {column.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, i) => (
              <tr key={`${String(row.cells[0])}-${i}`} className="border-b border-line last:border-b-0">
                {row.cells.map((cell, k) => {
                  const column = table.columns[k];
                  const text = tableCellText(column.format, cell);
                  const align = column.align === 'right' ? 'text-right' : 'text-left';
                  if (k === 0) {
                    return (
                      <th key={k} scope="row" className={cx('py-1.5 pr-4 align-top text-ink [overflow-wrap:anywhere]', align, row.total ? 'font-semibold' : 'font-normal')}>
                        {text}
                      </th>
                    );
                  }
                  return (
                    <td key={k} className={cx('whitespace-nowrap py-1.5 pl-4 align-top', align, cell === null ? 'text-ink-secondary' : 'text-ink', row.total && 'font-semibold')}>
                      {text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function TableReportCard({ card }: { card: TableReportCardData }) {
  const headingId = useId();
  return (
    <section role="region" aria-labelledby={headingId} data-hiku-card="table_report" data-hiku-report={card.report} className="overflow-hidden rounded-card border border-line-strong">
      <header className="border-b border-line px-4 py-3">
        <h3 id={headingId} className="text-sm font-semibold text-ink">
          {card.title}
        </h3>
        <p className="text-label text-ink-secondary [overflow-wrap:anywhere]">{card.covers}</p>
      </header>
      <div className="space-y-5 px-4 py-3">
        {card.tables.map((table, i) => (
          <ReportTable key={`${table.title}-${i}`} table={table} />
        ))}
      </div>
      {card.footnotes.length > 0 && (
        <footer className="space-y-1 border-t border-line bg-surface-secondary px-4 py-3">
          {card.footnotes.map((note, i) => (
            <p key={i} className="text-label text-ink-secondary [overflow-wrap:anywhere]">
              {note}
            </p>
          ))}
        </footer>
      )}
    </section>
  );
}
