/**
 * Ask Hiku: the generic report card the APP draws (ready-made reports, `type: 'table_report'`).
 *
 * A ready-made report (ready-reports/, tools/ready-report-tools.ts) answers a whole question with the
 * numbers already worked out by code. This card carries them to the page: a title, ONE line saying what
 * period and scope the figures cover and when they were read, one to four titled tables, and short
 * footnotes for the definitions and caveats. Hiku does not retype the tables; it adds what they mean.
 *
 * The card is built by the server and CHECKED by the server before it is posted (`buildTableReportCard`
 * returns null for anything that is not exactly this shape, never throws); the web parses it again
 * defensively (web/src/lib/hiku/table-report.ts). No id, no name of a person, no free text from a
 * candidate ever goes on it: counts, labels the code wrote, and (in `covers`) the cleaned title of the
 * job or agent the report is about.
 *
 * Cells: a `text` column holds strings, a `count` column holds whole numbers >= 0, a `percent` column
 * holds whole numbers >= 0 (a share can pass 100). `null` is a figure that is not available (a count) or
 * a share with no base (a percent): the page draws "n/a" and a dash. Zero is drawn as 0.
 */

export const TABLE_REPORT_CARD_TYPE = 'table_report';
export const TABLE_REPORT_CARD_VERSION = 1;

export const TABLE_REPORT_LIMITS = Object.freeze({
  tables: 4,
  columns: 5,
  rows: 40,
  footnotes: 8,
  text: 200,
  footnote: 500,
  /** Whole card, as JSON (a chat message's card is capped at 64 KB by the database). */
  bytes: 24_000,
});

export type TableColumnFormat = 'text' | 'count' | 'percent';
export type TableColumnAlign = 'left' | 'right';
export type TableCell = string | number | null;

export interface TableReportColumn {
  label: string;
  format: TableColumnFormat;
  align: TableColumnAlign;
}

export interface TableReportRow {
  cells: TableCell[];
  /** A total or a sum line: the page draws it in bold. */
  total?: true;
}

export interface TableReportTable {
  title: string;
  columns: TableReportColumn[];
  rows: TableReportRow[];
  /**
   * The row labels of this table (except a total row's) are text from data (a stage name staff wrote in Ashby). The page
   * draws them; the model's transcript of the card prints those rows by position and count only (B1).
   */
  labels_from_data?: true;
}

export interface TableReportCard {
  type: typeof TABLE_REPORT_CARD_TYPE;
  v: typeof TABLE_REPORT_CARD_VERSION;
  /** The report's key in the registry ("daily_funnel"); a code, never shown as is. */
  report: string;
  title: string;
  /** One line: the period, the scope and when the figures were read. */
  covers: string;
  /**
   * The same facts as `covers` WITHOUT any text other people wrote (a job's title): what the model reads of this
   * card on later turns. The page does not draw it.
   */
  model_note?: string;
  /**
   * Whole numbers the transcript keeps beside the tables (the "N more without an AI scorecard" figures): codes and
   * integers only, never free text. The page does not draw them.
   */
  model_numbers?: Record<string, number>;
  tables: TableReportTable[];
  footnotes: string[];
}

const REPORT_KEY_RE = /^[a-z][a-z0-9_]{0,40}$/;
// eslint-disable-next-line no-control-regex
const BAD_TEXT = /[\u0000-\u001f\u007f\u2028\u2029]/;

function okText(value: unknown, max: number): value is string {
  // The at sign is refused in any width (NFKC folds the fullwidth one): text that could be an address never goes on a card.
  return typeof value === 'string' && value.trim() !== '' && value.length <= max && !BAD_TEXT.test(value) && !value.normalize('NFKC').includes('@');
}

const NUMBER_KEY_RE = /^[a-z][a-z0-9_]{0,60}$/;

function column(raw: unknown): TableReportColumn | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (!okText(c.label, TABLE_REPORT_LIMITS.text)) return null;
  if (c.format !== 'text' && c.format !== 'count' && c.format !== 'percent') return null;
  if (c.align !== 'left' && c.align !== 'right') return null;
  return { label: c.label, format: c.format, align: c.align };
}

function cellOk(format: TableColumnFormat, value: unknown): value is TableCell {
  if (format === 'text') return okText(value, TABLE_REPORT_LIMITS.text);
  if (value === null) return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1e9;
}

/**
 * The card as the page may draw it, or null when anything is off (a wrong type, too many tables, a cell
 * that does not fit its column, text with a control character or an at sign, a card over its byte cap).
 * Rebuilds the object field by field: nothing the caller attached survives.
 */
export function buildTableReportCard(input: unknown): TableReportCard | null {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const i = input as Record<string, unknown>;
    if (typeof i.report !== 'string' || !REPORT_KEY_RE.test(i.report)) return null;
    if (!okText(i.title, TABLE_REPORT_LIMITS.text) || !okText(i.covers, TABLE_REPORT_LIMITS.text * 2)) return null;
    if (!Array.isArray(i.tables) || i.tables.length < 1 || i.tables.length > TABLE_REPORT_LIMITS.tables) return null;
    const tables: TableReportTable[] = [];
    for (const t of i.tables) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
      const tt = t as Record<string, unknown>;
      if (!okText(tt.title, TABLE_REPORT_LIMITS.text)) return null;
      if (!Array.isArray(tt.columns) || tt.columns.length < 1 || tt.columns.length > TABLE_REPORT_LIMITS.columns) return null;
      const columns: TableReportColumn[] = [];
      for (const c of tt.columns) {
        const parsed = column(c);
        if (!parsed) return null;
        columns.push(parsed);
      }
      if (!Array.isArray(tt.rows) || tt.rows.length < 1 || tt.rows.length > TABLE_REPORT_LIMITS.rows) return null;
      const rows: TableReportRow[] = [];
      for (const r of tt.rows) {
        if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
        const rr = r as Record<string, unknown>;
        if (!Array.isArray(rr.cells) || rr.cells.length !== columns.length) return null;
        const cells: TableCell[] = [];
        for (let k = 0; k < columns.length; k += 1) {
          if (!cellOk(columns[k].format, rr.cells[k])) return null;
          cells.push(rr.cells[k] as TableCell);
        }
        rows.push({ cells, ...(rr.total === true ? { total: true as const } : {}) });
      }
      tables.push({ title: tt.title, columns, rows, ...(tt.labels_from_data === true ? { labels_from_data: true as const } : {}) });
    }
    const rawNotes = i.footnotes === undefined ? [] : i.footnotes;
    if (!Array.isArray(rawNotes) || rawNotes.length > TABLE_REPORT_LIMITS.footnotes) return null;
    const footnotes: string[] = [];
    for (const n of rawNotes) {
      if (!okText(n, TABLE_REPORT_LIMITS.footnote)) return null;
      footnotes.push(n);
    }
    if (i.model_note !== undefined && !okText(i.model_note, TABLE_REPORT_LIMITS.text * 2)) return null;
    let modelNumbers: Record<string, number> | undefined;
    if (i.model_numbers !== undefined) {
      if (!i.model_numbers || typeof i.model_numbers !== 'object' || Array.isArray(i.model_numbers)) return null;
      const entries = Object.entries(i.model_numbers as Record<string, unknown>);
      if (entries.length > 12) return null;
      modelNumbers = {};
      for (const [k, v] of entries) {
        if (!NUMBER_KEY_RE.test(k) || typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 1e9) return null;
        modelNumbers[k] = v;
      }
    }
    const card: TableReportCard = {
      type: TABLE_REPORT_CARD_TYPE,
      v: TABLE_REPORT_CARD_VERSION,
      report: i.report,
      title: i.title,
      covers: i.covers as string,
      ...(typeof i.model_note === 'string' ? { model_note: i.model_note } : {}),
      ...(modelNumbers && Object.keys(modelNumbers).length > 0 ? { model_numbers: modelNumbers } : {}),
      tables,
      footnotes,
    };
    if (JSON.stringify(card).length > TABLE_REPORT_LIMITS.bytes) return null;
    return card;
  } catch {
    return null;
  }
}

/** Is this stored card one of ours (for the transcript and the guards)? */
export function isTableReportCard(card: unknown): card is Record<string, unknown> {
  return !!card && typeof card === 'object' && !Array.isArray(card) && (card as Record<string, unknown>).type === TABLE_REPORT_CARD_TYPE;
}

function cellText(format: TableColumnFormat, cell: TableCell): string {
  if (cell === null) return format === 'percent' ? '-' : 'n/a';
  if (typeof cell === 'number') return format === 'percent' ? `${cell}%` : String(cell);
  return cell;
}

/**
 * What the model reads of this card on LATER turns (render.ts): the numbers, once, compactly, one line per table
 * ("Funnel [Candidates / Share of previous step]: Imported 120; Dialled 80 (67%); ..."), the card's own extra numbers,
 * then a reminder that the app drew the tables. Built from the stored card only, so it can never differ from what the
 * user saw. TEXT FROM DATA never goes in: the rows of a `labels_from_data` table print as "#1 5; #2 2" (position and
 * count), because a stage name is text staff wrote in Ashby and the model reads such text only inside untrusted blocks.
 */
export function tableReportTranscript(card: unknown): string {
  const built = buildTableReportCard(card);
  if (!built) return 'report card';
  const tables = built.tables.map((t) => {
    let position = 0;
    const rows = t.rows.map((r) => {
      const [first, ...rest] = r.cells;
      const fromData = t.labels_from_data === true && r.total !== true;
      position += fromData ? 1 : 0;
      const label = fromData ? `#${position}` : cellText(t.columns[0].format, first);
      const figures = rest.map((c, k) => {
        const col = t.columns[k + 1];
        return col.format === 'percent' ? `(${cellText('percent', c)})` : cellText(col.format, c);
      });
      return `${label} ${figures.join(' ')}`.trim();
    });
    const heads = t.columns.slice(1).map((c) => c.label).join(' / ');
    return `${t.title}${heads ? ` [${heads}]` : ''}: ${rows.join('; ')}`;
  });
  const numbers = built.model_numbers ? Object.entries(built.model_numbers).map(([k, v]) => `${k}=${v}`).join(', ') : '';
  return `report card shown to the user, drawn by the app (do not retype it): ${built.title}. ${built.model_note ?? 'period and scope as drawn'}. ${tables.join('. ')}.${numbers ? ` Also: ${numbers}.` : ''}`;
}
