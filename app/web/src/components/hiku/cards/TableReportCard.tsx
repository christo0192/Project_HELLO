/**
 * The generic report card (ready-made reports, `table_report`, lib/hiku/table-report.ts): the title, ONE line
 * for the period, scope and when it was read, then each table as a real table (a caption, column headers with
 * scope="col", the first column as row headers, counts and shares right-aligned in tabular figures, zero shown
 * as 0, a dash where a share has no base, "n/a" where a count could not be read), then the footnotes as plain
 * text. Every word is the server's. On a narrow screen a table scrolls sideways inside its own box rather than
 * squeezing its figures; the box takes focus (so the keyboard can scroll it) ONLY while it really overflows, so a
 * table that fits adds no empty tab stop. A share with no base is a dash with "no base" for a screen reader.
 */
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { cx } from '../../design/cx';
import { tableCellText, type TableReportCardData, type TableReportTable } from '../../../lib/hiku/table-report';

/** Does the box scroll sideways? Measured on mount and whenever its size changes. */
function useOverflows(ref: RefObject<HTMLElement | null>): boolean {
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => setOverflows(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return overflows;
}

function CellText({ format, cell }: { format: 'text' | 'count' | 'percent'; cell: number | string | null }) {
  const text = tableCellText(format, cell);
  // The dash alone says nothing to a screen reader: "no base" is the reason there is no share.
  if (cell === null && format === 'percent') {
    return (
      <>
        <span aria-hidden="true">{text}</span>
        <span className="sr-only">no base</span>
      </>
    );
  }
  return <>{text}</>;
}

function ReportTable({ table }: { table: TableReportTable }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const overflows = useOverflows(box);
  return (
    <div className="space-y-1.5 break-inside-avoid">
      <h4 id={`${id}-title`} className="text-sm font-semibold text-ink">
        {table.title}
      </h4>
      {/* The box scrolls on a narrow screen; it is a focus stop (a labelled region) only while it overflows, so a keyboard user can scroll it. */}
      <div
        ref={box}
        {...(overflows ? { role: 'region', 'aria-labelledby': `${id}-title`, tabIndex: 0 } : {})}
        className="overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
      >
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
                  const align = column.align === 'right' ? 'text-right' : 'text-left';
                  if (k === 0) {
                    return (
                      <th key={k} scope="row" className={cx('py-1.5 pr-4 align-top text-ink [overflow-wrap:anywhere]', align, row.total ? 'font-semibold' : 'font-normal')}>
                        <CellText format={column.format} cell={cell} />
                      </th>
                    );
                  }
                  return (
                    <td key={k} className={cx('whitespace-nowrap py-1.5 pl-4 align-top', align, cell === null ? 'text-ink-secondary' : 'text-ink', row.total && 'font-semibold')}>
                      <CellText format={column.format} cell={cell} />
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
