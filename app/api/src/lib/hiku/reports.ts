/**
 * Ask Hiku, slice S7: reports (design 2.7 and 6; rulings R33, R48, R51, R54). Pure functions, no I/O.
 *
 * A report is built from the answers of EXISTING summary routes read with the user's own token
 * (tools/report-tools.ts does the reads) into one fixed structure, `HikuReportData`, which is stored
 * in `hiku_reports.data`. Everything a person or the model later sees comes from that stored row:
 *  - the card `{type:'report', report_id, title, rows:[{label, value}], exports}` (R33: the title is a
 *    fixed template plus the dates, each label a fixed string by row key, each value a number or a
 *    fixed-format string; nothing from the model and nothing a person chose, R54);
 *  - the CSV export (every cell neutralised against spreadsheet formulas: leading `=`, `+`, `-`, `@`,
 *    tab, CR or LF gets an apostrophe; RFC 4180 quoting);
 *  - the print view (plain data for the web to render; no HTML is built here).
 *
 * The stored numbers are the ONLY numbers in `data` the grounding check can harvest (R48): row keys
 * and kinds are words, the range is ISO days (never harvested), ids sit under `_id` keys (skipped),
 * and `as_of` values are ISO instants (skipped). A rate is stored as a ratio WITH its numerator and
 * denominator, so "61%" grounds from 0.61 and the calculator may divide the two counts exactly.
 *
 * Aggregates only: no report lists candidates.
 */

import { CSV_BOM, neutralizeFormulaCell } from '../export-csv.js';
import {
  HIKU_REPORT_CSV_COLUMNS,
  HIKU_REPORT_NOT_AVAILABLE,
  HIKU_REPORT_PRINT_TEXT,
  HIKU_REPORT_ROW_LABELS,
  reportTitle,
  type HikuReportKind,
} from './report-messages.js';

export type HikuReportRowKind = 'count' | 'ratio' | 'score';

export interface HikuReportRow {
  key: string;
  kind: HikuReportRowKind;
  value: number | null;
  numerator?: number | null;
  denominator?: number | null;
}

export interface HikuReportData {
  kind: HikuReportKind;
  range: { from: string; to: string };
  scope: { job_id: string | null; role_id: string | null };
  rows: HikuReportRow[];
  /** When each source last recalculated, as the source said (ISO instant or null). */
  as_of: Record<string, string | null>;
}

export interface HikuStoredReport {
  id: string;
  conversationId: string | null;
  ownerId: string;
  kind: HikuReportKind;
  params: Record<string, unknown>;
  data: HikuReportData;
  sources: unknown;
  generatedAt: string;
}

export class HikuReportSourceError extends Error {
  constructor(readonly source: string) {
    super(`hiku_report_bad_source:${source}`);
    this.name = 'HikuReportSourceError';
  }
}

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function ratioRow(key: string, numerator: number | null, denominator: number | null, given?: unknown): HikuReportRow {
  let value: number | null = null;
  if (numerator !== null && denominator !== null && denominator > 0) value = numerator / denominator;
  // The route's own conversion when it states one (the same division), so the card equals the source.
  const stated = finite(given);
  if (stated !== null && stated >= 0 && stated <= 1 && value !== null) value = stated;
  return { key, kind: 'ratio', value, numerator, denominator };
}

// ── sources ─────────────────────────────────────────────────────────────

const FUNNEL_COUNTS = [
  'entered_parse', 'parsed_ok', 'dialed', 'connected', 'consent_passed', 'answered_ge1', 'scored', 'qualified', 'on_hold',
  'disqualified', 'human_review', 'attempts_total', 'connects_total',
] as const;

/** GET /api/funnel/summary: the counts of the window and three rates (numerator and denominator kept). */
export function funnelRows(raw: unknown): { rows: HikuReportRow[]; asOf: string | null } {
  const r = obj(raw);
  const totals = obj(r?.totals);
  if (!r || !totals) throw new HikuReportSourceError('funnel');
  const conversions = obj(r.conversions) ?? {};
  const t = (k: string) => count(totals[k]);
  const rows: HikuReportRow[] = FUNNEL_COUNTS.map((k) => ({ key: `funnel.${k}`, kind: 'count', value: t(k) }));
  rows.push(ratioRow('funnel.dial_to_connect', t('connected'), t('dialed'), conversions.dial_to_connect));
  rows.push(ratioRow('funnel.scored_to_qualified', t('qualified'), t('scored'), conversions.scored_to_qualified));
  rows.push(ratioRow('funnel.connects_per_attempt', t('connects_total'), t('attempts_total')));
  return { rows, asOf: isoOrNull(r.refreshed_at) ?? isoOrNull(obj(r.meta)?.rollup_refreshed_at) };
}

const IMPACT_STEPS = ['came_in', 'called', 'connected', 'scored', 'decided', 'moved_forward', 'r1', 'r2', 'offer', 'hired'] as const;
const IMPACT_VERDICTS = ['select', 'borderline', 'reject', 'held', 'none'] as const;

/** GET /api/impact/summary: how many reached each step, and the verdict totals. */
export function impactRows(raw: unknown): { rows: HikuReportRow[]; asOf: string | null } {
  const r = obj(raw);
  if (!r || !Array.isArray(r.pipeline)) throw new HikuReportSourceError('impact');
  const reached = new Map<string, number | null>();
  for (const item of r.pipeline.slice(0, 20)) {
    const p = obj(item);
    if (p && typeof p.step === 'string' && p.step.length <= 32) reached.set(p.step, count(p.reached));
  }
  const rows: HikuReportRow[] = IMPACT_STEPS.map((s) => ({ key: `impact.${s}`, kind: 'count', value: reached.get(s) ?? null }));
  const verdicts = new Map<string, number | null>();
  const vo = obj(r.verdictOutcomes);
  for (const item of Array.isArray(vo?.rows) ? (vo!.rows as unknown[]).slice(0, 20) : []) {
    const v = obj(item);
    if (v && typeof v.verdict === 'string' && v.verdict.length <= 32) verdicts.set(v.verdict, count(v.total));
  }
  for (const v of IMPACT_VERDICTS) rows.push({ key: `impact.verdict_${v}`, kind: 'count', value: verdicts.get(v) ?? null });
  return { rows, asOf: isoOrNull(obj(r.meta)?.lastPassAt) ?? isoOrNull(obj(r.meta)?.generatedAt) };
}

/** GET /api/candidates/summary: all-time phone screening results (aggregates). */
export function assessedRows(raw: unknown): { rows: HikuReportRow[]; asOf: null } {
  const r = obj(raw);
  if (!r) throw new HikuReportSourceError('candidates');
  const dist = obj(r.recommendation_distribution) ?? {};
  return {
    rows: [
      { key: 'assessed.count', kind: 'count', value: count(r.assessed_count) },
      { key: 'assessed.average_score', kind: 'score', value: finite(r.average_score) },
      { key: 'assessed.advance', kind: 'count', value: count(dist.advance) },
      { key: 'assessed.hold', kind: 'count', value: count(dist.hold) },
      { key: 'assessed.reject', kind: 'count', value: count(dist.reject) },
    ],
    asOf: null,
  };
}

// ── what the model is given (and what result_summary stores) ────────────

/** The figures the model may quote: one entry per row; a rate with its two counts. */
export function reportFigures(data: HikuReportData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const row of data.rows.slice(0, 60)) {
    if (labelOf(row.key) === null) continue;
    const name = row.key.replace('.', '_');
    out[name] = row.kind === 'ratio' ? { ratio: row.value, numerator: row.numerator ?? null, denominator: row.denominator ?? null } : row.value;
  }
  return out;
}

// ── card, CSV, print ────────────────────────────────────────────────────

export const HIKU_REPORT_EXPORT_FORMATS = ['csv', 'print'] as const;
export type HikuReportExportFormat = (typeof HIKU_REPORT_EXPORT_FORMATS)[number];

/** A figure as shown: a count or score as a number; a rate as "61.0% (73 of 120)"; missing as the fixed text. */
export function displayValue(row: HikuReportRow): number | string {
  if (row.value === null || !Number.isFinite(row.value)) return HIKU_REPORT_NOT_AVAILABLE;
  if (row.kind !== 'ratio') return row.value;
  const pct = (Math.round(row.value * 1000) / 10).toFixed(1);
  return `${pct}% (${row.numerator ?? 0} of ${row.denominator ?? 0})`;
}

function labelOf(key: string): string | null {
  return Object.prototype.hasOwnProperty.call(HIKU_REPORT_ROW_LABELS, key) ? HIKU_REPORT_ROW_LABELS[key] : null;
}

/** The card a report turn posts: built from the STORED row only (R33). */
export function buildReportCard(report: Pick<HikuStoredReport, 'id' | 'kind' | 'data'>): Record<string, unknown> {
  const rows: Array<{ label: string; value: number | string }> = [];
  for (const row of report.data.rows.slice(0, 60)) {
    const label = labelOf(row.key);
    if (label) rows.push({ label, value: displayValue(row) });
  }
  return {
    type: 'report',
    report_id: report.id,
    title: reportTitle(report.kind, report.data.range.from, report.data.range.to),
    rows,
    exports: [...HIKU_REPORT_EXPORT_FORMATS],
  };
}

/**
 * One CSV cell: formula-neutralised (an apostrophe before a leading `=`, `+`, `-`, `@`, tab, CR or LF,
 * also after leading spaces, as lib/export-csv.ts does; a cell that STARTS with tab, CR or LF is
 * prefixed too), then RFC 4180 quoted.
 */
export function reportCsvCell(field: string): string {
  const first = field[0];
  const safe = first === '\t' || first === '\r' || first === '\n' ? `'${field}` : neutralizeFormulaCell(field);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The CSV of a stored report: fixed header, one line per figure, every cell formula-neutralised. */
export function buildReportCsv(report: Pick<HikuStoredReport, 'kind' | 'data'>): string {
  const lines: string[] = [HIKU_REPORT_CSV_COLUMNS.map(reportCsvCell).join(',')];
  const title = reportTitle(report.kind, report.data.range.from, report.data.range.to);
  for (const row of report.data.rows.slice(0, 60)) {
    const label = labelOf(row.key);
    if (!label) continue;
    const cells = [
      title,
      report.data.range.from,
      report.data.range.to,
      label,
      row.value === null ? '' : String(row.value),
      row.kind === 'ratio' && row.numerator !== null && row.numerator !== undefined ? String(row.numerator) : '',
      row.kind === 'ratio' && row.denominator !== null && row.denominator !== undefined ? String(row.denominator) : '',
    ];
    lines.push(cells.map(reportCsvCell).join(','));
  }
  return `${CSV_BOM}${lines.join('\r\n')}\r\n`;
}

/** The fixed filename of a report's CSV (from its validated UUID; never anything a person chose). */
export function reportCsvFilename(id: string): string {
  return `hiku-report-${id}.csv`;
}

/** IST date-time as "2026-12-14 09:30". */
function istStamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + 330 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/** The print view: plain data (fixed sentences, labels and values) for the web to lay out. No HTML. */
export function buildReportPrint(report: HikuStoredReport): Record<string, unknown> {
  const card = buildReportCard(report);
  return {
    report_id: report.id,
    kind: report.kind,
    title: card.title,
    from: report.data.range.from,
    to: report.data.range.to,
    generated_at: report.generatedAt,
    lines: [HIKU_REPORT_PRINT_TEXT.generated.replace('{generated}', istStamp(report.generatedAt))],
    rows: card.rows,
    footer: HIKU_REPORT_PRINT_TEXT.footer,
  };
}

// ── dates ───────────────────────────────────────────────────────────────

/** Today's IST calendar day. */
export function istToday(nowMs: number): string {
  return new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** The IST hour now (0-23). */
export function istHour(nowMs: number): number {
  return new Date(nowMs + 330 * 60 * 1000).getUTCHours();
}
