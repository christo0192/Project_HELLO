/**
 * One block of a Hiku report (S7), on the report card and in the print view alike: its heading, its clock
 * note and its as-of line as visible text (never a tooltip), then a real table: a caption, the figures as
 * row headers, the values right-aligned in tabular figures, "not available" in muted ink. Every word is
 * the server's (R33): the heading, note, as-of line, row labels and the rate strings
 * ("61.0% (73 of 120)") come from the stored report; only the two column headers are this page's.
 */
import { useId } from 'react';
import { cx } from '../../design/cx';
import { HIKU_COPY, HIKU_REPORT_NOT_AVAILABLE } from '../../../lib/hiku/copy';
import type { HikuReportBlock } from '../../../lib/hiku/types';

/**
 * A value exactly as the server sent it (the card, the CSV and the print view agree): a whole number only
 * gains thousands separators ("1,240"), -0 is "0", any other number is its own digits (never rounded),
 * and a string (a rate, "not available") is shown as it came.
 */
export function reportValueText(value: number | string): string {
  if (typeof value !== 'number') return value;
  if (Object.is(value, -0)) return '0';
  return Number.isSafeInteger(value) ? value.toLocaleString('en-US') : String(value);
}

export interface ReportBlockViewProps {
  block: HikuReportBlock;
  /** h4 on the card (under the card's h3), h2 in the print view (under the page's h1). */
  headingLevel: 2 | 4;
}

export function ReportBlockView({ block, headingLevel }: ReportBlockViewProps) {
  const id = useId();
  const Heading = headingLevel === 2 ? 'h2' : 'h4';
  return (
    <div className="space-y-2 break-inside-avoid" data-hiku-report-block="">
      <div className="break-after-avoid">
        <Heading id={`${id}-heading`} className={cx('text-ink', headingLevel === 2 ? 'text-section' : 'text-sm font-semibold')}>
          {block.heading}
        </Heading>
        <p id={`${id}-note`} className="text-label text-ink-secondary">
          {block.note}
        </p>
        <p id={`${id}-as-of`} className="text-label text-ink-secondary">
          {block.as_of}
        </p>
      </div>
      <table className="w-full border-collapse text-sm tabular-nums" aria-describedby={`${id}-note ${id}-as-of`}>
        <caption className="sr-only">{block.heading}</caption>
        <thead>
          <tr className="border-b border-line-strong">
            <th scope="col" className="py-1.5 pr-4 text-left text-label font-medium text-ink-secondary">
              {HIKU_COPY.reportFigure}
            </th>
            <th scope="col" className="py-1.5 text-right text-label font-medium text-ink-secondary">
              {HIKU_COPY.reportValue}
            </th>
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, i) => {
            const missing = row.value === HIKU_REPORT_NOT_AVAILABLE;
            return (
              <tr key={`${row.label}-${i}`} className="border-b border-line last:border-b-0">
                <th scope="row" className="py-1.5 pr-4 text-left align-top font-normal text-ink [overflow-wrap:anywhere]">
                  {row.label}
                </th>
                <td className={cx('py-1.5 text-right align-top [overflow-wrap:anywhere]', missing ? 'text-ink-secondary' : 'text-ink')}>
                  {reportValueText(row.value)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
