/**
 * Ask Hiku: the generic report card the app draws (`type: 'table_report'`, API ready-reports/card.ts).
 *
 * Checked in full before it is drawn, like every other card (cards.ts): a card whose fields are not exactly
 * what this page draws (a wrong type, a cell that does not fit its column, too many tables or rows, a
 * number that is not a whole number) is `null` and the page shows a neutral notice. Nothing here throws.
 * Every string is cleaned (text.ts) and only ever rendered as React text.
 *
 * Cells: a `text` column holds strings; a `count` column holds whole numbers or null ("n/a"); a `percent`
 * column holds whole numbers or null (a dash: the share has no base). Zero is 0.
 */
import { cleanLine } from './text';

export type TableColumnFormat = 'text' | 'count' | 'percent';
export type TableCell = string | number | null;

export interface TableReportColumn {
  label: string;
  format: TableColumnFormat;
  align: 'left' | 'right';
}

export interface TableReportRow {
  cells: TableCell[];
  total: boolean;
}

export interface TableReportTable {
  title: string;
  columns: TableReportColumn[];
  rows: TableReportRow[];
}

export interface TableReportCardData {
  report: string;
  title: string;
  covers: string;
  tables: TableReportTable[];
  footnotes: string[];
}

export const TABLE_REPORT_WEB_LIMITS = { tables: 4, columns: 5, rows: 40, footnotes: 8 } as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
/** The largest number a cell may hold, as the server's builder caps it (ready-reports/card.ts). */
export const TABLE_REPORT_MAX_NUMBER = 1_000_000_000;
/** Text cleaned for drawing; null when nothing is left (a header or row label is never drawn empty). */
const clean = (v: string): string | null => {
  const text = cleanLine(v);
  return text === '' ? null : text;
};

/** The text of one cell: thousands separators on counts, a percent sign, "n/a" and a dash for no figure. */
export function tableCellText(format: TableColumnFormat, cell: TableCell): string {
  if (cell === null) return format === 'percent' ? '–' : 'n/a';
  if (typeof cell === 'string') return cell;
  if (Object.is(cell, -0)) return format === 'percent' ? '0%' : '0';
  return format === 'percent' ? `${cell.toLocaleString('en-US')}%` : cell.toLocaleString('en-US');
}

export function parseTableReportCard(raw: unknown): TableReportCardData | null {
  try {
    if (!isObj(raw) || raw.type !== 'table_report' || raw.v !== 1) return null;
    if (!nonEmpty(raw.report) || !nonEmpty(raw.title) || !nonEmpty(raw.covers)) return null;
    if (!Array.isArray(raw.tables) || raw.tables.length < 1 || raw.tables.length > TABLE_REPORT_WEB_LIMITS.tables) return null;
    const tables: TableReportTable[] = [];
    for (const t of raw.tables) {
      if (!isObj(t) || !nonEmpty(t.title)) return null;
      if (!Array.isArray(t.columns) || t.columns.length < 1 || t.columns.length > TABLE_REPORT_WEB_LIMITS.columns) return null;
      const columns: TableReportColumn[] = [];
      for (const c of t.columns) {
        if (!isObj(c) || !nonEmpty(c.label)) return null;
        if (c.format !== 'text' && c.format !== 'count' && c.format !== 'percent') return null;
        if (c.align !== 'left' && c.align !== 'right') return null;
        const label = clean(c.label);
        if (label === null) return null;
        columns.push({ label, format: c.format, align: c.align });
      }
      if (!Array.isArray(t.rows) || t.rows.length < 1 || t.rows.length > TABLE_REPORT_WEB_LIMITS.rows) return null;
      const rows: TableReportRow[] = [];
      for (const r of t.rows) {
        if (!isObj(r) || !Array.isArray(r.cells) || r.cells.length !== columns.length) return null;
        const cells: TableCell[] = [];
        for (let k = 0; k < columns.length; k += 1) {
          const cell = r.cells[k];
          if (columns[k].format === 'text') {
            const text = nonEmpty(cell) ? clean(cell) : null;
            if (text === null) return null;
            cells.push(text);
          } else if (cell === null) {
            cells.push(null);
          } else if (typeof cell === 'number' && Number.isInteger(cell) && cell >= 0 && cell <= TABLE_REPORT_MAX_NUMBER) {
            cells.push(cell);
          } else {
            return null;
          }
        }
        rows.push({ cells, total: r.total === true });
      }
      const title = clean(t.title);
      if (title === null) return null;
      tables.push({ title, columns, rows });
    }
    const notes = raw.footnotes === undefined || raw.footnotes === null ? [] : raw.footnotes;
    if (!Array.isArray(notes) || notes.length > TABLE_REPORT_WEB_LIMITS.footnotes || !notes.every(nonEmpty)) return null;
    const title = clean(raw.title);
    const covers = clean(raw.covers);
    const footnotes = (notes as string[]).map(clean);
    if (title === null || covers === null || footnotes.some((n) => n === null)) return null;
    return { report: raw.report, title, covers, tables, footnotes: footnotes as string[] };
  } catch {
    return null;
  }
}
