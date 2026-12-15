/**
 * Ask Hiku, slice S7: reports (design 2.7 and 6; rulings R33, R48, R51, R54, R60). Pure functions, no I/O.
 *
 * A report is built from the answers of EXISTING summary routes read with the user's own token
 * (tools/report-tools.ts does the reads) into one fixed structure, `HikuReportData`, which is stored
 * in `hiku_reports.data`. Everything a person or the model later sees comes from that stored row:
 *  - the card `{type:'report', report_id, title, scope, blocks:[{heading, note, as_of, rows:[{label,
 *    value}]}], exports}` (R33: the title is a fixed template plus the dates, the scope a fixed phrase
 *    plus the job's or agent's name as the server read it in the ownership check (stored in `params`,
 *    never in `data`, never sent to the model; its id when no name was stored), each label a fixed
 *    string by row key, each value a number or a fixed-format string; nothing from the model, R54);
 *  - the CSV export (every cell neutralised against spreadsheet formulas: leading `=`, `+`, `-`, `@`,
 *    tab, CR or LF gets an apostrophe; RFC 4180 quoting);
 *  - the print view (plain data for the web to render; no HTML is built here).
 *
 * BLOCKS AND CLOCKS (R60, review F4). Each source is its own block with its own clock, verified in the
 * SQL: the impact summary counts IST days (`impact_summary_v2` reads the window in Asia/Kolkata,
 * migration 0190); the funnel rollup's `cohort_day` is `occurred_at::date` in the database session's
 * zone, UTC (0184), and its grain is a UTC day, so it cannot be re-cut into IST days exactly. So the
 * two are never mixed silently: every block says its clock (stored, on the card, in the CSV and the
 * print view, and to the model), and every rate is a ratio of two counts of ONE block.
 *
 * The stored numbers are the ONLY numbers in `data` the grounding check can harvest (R48): row keys,
 * kinds, sources and clocks are words, the range is ISO days (never harvested), ids sit under `_id`
 * keys (skipped), and `as_of` values are ISO instants (skipped). A rate is stored as a ratio WITH its
 * numerator and denominator, so "61%" grounds from 0.61 and the calculator may divide the two counts.
 *
 * Aggregates only: no report lists candidates.
 */

import { CSV_BOM, neutralizeFormulaCell } from '../export-csv.js';
import {
  HIKU_REPORT_AS_OF,
  HIKU_REPORT_AS_OF_UNKNOWN,
  HIKU_REPORT_BLOCKS,
  HIKU_REPORT_CSV_COLUMNS,
  HIKU_REPORT_NOT_AVAILABLE,
  HIKU_REPORT_PRINT_TEXT,
  HIKU_REPORT_ROW_LABELS,
  HIKU_REPORT_SCOPE,
  reportTitle,
  type HikuReportKind,
  type HikuReportSource,
} from './report-messages.js';

export type HikuReportRowKind = 'count' | 'ratio' | 'score';
export type HikuReportClock = 'ist_days' | 'utc_days' | 'all_time';

export interface HikuReportRow {
  key: string;
  kind: HikuReportRowKind;
  value: number | null;
  numerator?: number | null;
  denominator?: number | null;
}

export interface HikuReportBlock {
  source: HikuReportSource;
  clock: HikuReportClock;
  /** When the source last recalculated, as the source said (ISO instant), or null when unknown. */
  as_of: string | null;
  rows: HikuReportRow[];
}

export interface HikuReportData {
  kind: HikuReportKind;
  range: { from: string; to: string };
  scope: { job_id: string | null; role_id: string | null };
  blocks: HikuReportBlock[];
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

export const SOURCE_CLOCKS: Readonly<Record<HikuReportSource, HikuReportClock>> = Object.freeze({ impact: 'ist_days', funnel: 'utc_days', candidates: 'all_time' });

type Obj = Record<string, unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function uuidOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length === 36 && UUID_RE.test(value) ? value.toLowerCase() : null;
}

/** Each rate and the two counts of the SAME block it divides (review F4: never across blocks). */
export const REPORT_RATES: Readonly<Record<string, readonly [string, string]>> = Object.freeze({
  'funnel.dial_to_connect': ['funnel.connected', 'funnel.dialed'],
  'funnel.scored_to_qualified': ['funnel.qualified', 'funnel.scored'],
  'funnel.connects_per_attempt': ['funnel.connects_total', 'funnel.attempts_total'],
});

function ratioRow(key: string, rows: readonly HikuReportRow[], given?: unknown): HikuReportRow {
  const [numKey, denKey] = REPORT_RATES[key];
  const numerator = rows.find((r) => r.key === numKey)?.value ?? null;
  const denominator = rows.find((r) => r.key === denKey)?.value ?? null;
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

/**
 * GET /api/funnel/summary: the counts of the window (UTC days) and three rates. The as-of time is the
 * rollup's own heartbeat; a rollup that has never run reads "not available" for every figure, never 0
 * (the route answers zeros then). The filter the route says it applied must be the one asked for.
 */
export function funnelBlock(raw: unknown, expected: { role_id?: string | null; job_id?: string | null } = {}): HikuReportBlock {
  const r = obj(raw);
  const totals = obj(r?.totals);
  if (!r || !totals) throw new HikuReportSourceError('funnel');
  const filters = obj(r.filters) ?? {};
  if ((uuidOrNull(filters.role_id) ?? null) !== (expected.role_id ?? null) || (uuidOrNull(filters.job_id) ?? null) !== (expected.job_id ?? null)) {
    throw new HikuReportSourceError('funnel_filter');
  }
  const meta = obj(r.meta) ?? {};
  const freshnessKnown = meta.rollup_freshness_known === true;
  const ranAt = isoOrNull(meta.rollup_refreshed_at);
  const neverRan = freshnessKnown && ranAt === null;
  const conversions = obj(r.conversions) ?? {};
  const rows: HikuReportRow[] = FUNNEL_COUNTS.map((k) => ({ key: `funnel.${k}`, kind: 'count', value: neverRan ? null : count(totals[k]) }));
  rows.push(ratioRow('funnel.dial_to_connect', rows, conversions.dial_to_connect));
  rows.push(ratioRow('funnel.scored_to_qualified', rows, conversions.scored_to_qualified));
  rows.push(ratioRow('funnel.connects_per_attempt', rows));
  return { source: 'funnel', clock: 'utc_days', as_of: freshnessKnown ? ranAt : null, rows };
}

const IMPACT_STEPS = ['came_in', 'called', 'connected', 'scored', 'decided', 'moved_forward', 'r1', 'r2', 'offer', 'hired'] as const;
const IMPACT_VERDICTS = ['select', 'borderline', 'reject', 'held', 'none'] as const;

/** GET /api/impact/summary (IST days): how many reached each step, and the verdict totals. */
export function impactBlock(raw: unknown, expected: { job?: string | null } = {}): HikuReportBlock {
  const r = obj(raw);
  if (!r || !Array.isArray(r.pipeline)) throw new HikuReportSourceError('impact');
  if ((uuidOrNull(obj(r.filters)?.job) ?? null) !== (expected.job ?? null)) throw new HikuReportSourceError('impact_filter');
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
  return { source: 'impact', clock: 'ist_days', as_of: isoOrNull(obj(r.meta)?.lastPassAt) ?? isoOrNull(obj(r.meta)?.generatedAt), rows };
}

/** GET /api/candidates/summary: all-time phone screening results, every job the user can see. */
export function assessedBlock(raw: unknown): HikuReportBlock {
  const r = obj(raw);
  if (!r) throw new HikuReportSourceError('candidates');
  const dist = obj(r.recommendation_distribution) ?? {};
  return {
    source: 'candidates',
    clock: 'all_time',
    as_of: null,
    rows: [
      { key: 'assessed.count', kind: 'count', value: count(r.assessed_count) },
      { key: 'assessed.average_score', kind: 'score', value: finite(r.average_score) },
      { key: 'assessed.advance', kind: 'count', value: count(dist.advance) },
      { key: 'assessed.hold', kind: 'count', value: count(dist.hold) },
      { key: 'assessed.reject', kind: 'count', value: count(dist.reject) },
    ],
  };
}

// ── what the model is given (and what result_summary stores) ────────────

function labelOf(key: string): string | null {
  return Object.prototype.hasOwnProperty.call(HIKU_REPORT_ROW_LABELS, key) ? HIKU_REPORT_ROW_LABELS[key] : null;
}

/** The stored blocks, bounded (R51): at most 3 blocks of at most 40 rows. */
function blocksOf(data: HikuReportData): HikuReportBlock[] {
  return (Array.isArray(data.blocks) ? data.blocks : []).slice(0, 3).map((b) => ({ ...b, rows: Array.isArray(b.rows) ? b.rows.slice(0, 40) : [] }));
}

/** The figures the model may quote, per block with its clock: a count or score as a number, a rate with its two counts. */
export function reportFigures(data: HikuReportData): Array<Record<string, unknown>> {
  return blocksOf(data).map((block) => {
    const figures: Record<string, unknown> = {};
    for (const row of block.rows) {
      if (labelOf(row.key) === null) continue;
      const name = row.key.slice(row.key.indexOf('.') + 1);
      figures[name] = row.kind === 'ratio' ? { ratio: row.value, numerator: row.numerator ?? null, denominator: row.denominator ?? null } : row.value;
    }
    return { source: block.source, clock: block.clock, as_of: block.as_of, figures };
  });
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

/** IST date-time as "2026-12-14 09:30". */
function istStamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + 330 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

// eslint-disable-next-line no-control-regex
const SCOPE_TITLE_CONTROL_RE = /[\u0000-\u001F\u007F]/g;

/**
 * The stored scope title (follow-up 1): the job's or agent's name the server read in the ownership
 * check, kept in the report's `params` (never `data`). Re-checked here for rows written by any
 * version: a string, control characters removed, at most 120 characters; else null.
 */
export function storedScopeTitle(params: unknown): string | null {
  const raw = params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>).scope_title : undefined;
  if (typeof raw !== 'string' || raw.length > 400) return null;
  const title = raw.replace(SCOPE_TITLE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return title === '' ? null : title;
}

/**
 * The scope of a stored report: the fixed phrase with the job's or agent's title (or its id when no
 * title was stored), and the id itself.
 */
export function reportScope(report: Pick<HikuStoredReport, 'data'> & { params?: unknown }): { phrase: string; id: string | null } {
  const job = uuidOrNull(report.data.scope?.job_id);
  const role = uuidOrNull(report.data.scope?.role_id);
  const title = storedScopeTitle(report.params);
  if (job) return { phrase: HIKU_REPORT_SCOPE.job.replace('{name}', title ?? job), id: job };
  if (role) return { phrase: HIKU_REPORT_SCOPE.agent.replace('{name}', title ?? role), id: role };
  return { phrase: HIKU_REPORT_SCOPE.all, id: null };
}

/** The fixed as-of line of a block. */
export function asOfLine(block: Pick<HikuReportBlock, 'as_of'>): string {
  const at = isoOrNull(block.as_of);
  return at ? HIKU_REPORT_AS_OF.replace('{as_of}', istStamp(at)) : HIKU_REPORT_AS_OF_UNKNOWN;
}

function blockView(block: HikuReportBlock): { heading: string; note: string; as_of: string; rows: Array<{ label: string; value: number | string }> } {
  const text = HIKU_REPORT_BLOCKS[block.source] ?? { heading: '', note: '' };
  const rows: Array<{ label: string; value: number | string }> = [];
  for (const row of block.rows) {
    const label = labelOf(row.key);
    if (label) rows.push({ label, value: displayValue(row) });
  }
  return { heading: text.heading, note: text.note, as_of: asOfLine(block), rows };
}

/** The card a report turn posts: built from the STORED row only (R33). */
export function buildReportCard(report: Pick<HikuStoredReport, 'id' | 'kind' | 'data'> & { params?: unknown }): Record<string, unknown> {
  const scope = reportScope(report);
  return {
    type: 'report',
    report_id: report.id,
    title: reportTitle(report.kind, report.data.range.from, report.data.range.to),
    scope: scope.phrase,
    scope_id: scope.id,
    blocks: blocksOf(report.data).filter((b) => Object.prototype.hasOwnProperty.call(HIKU_REPORT_BLOCKS, b.source)).map(blockView),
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

/** The CSV of a stored report: fixed header; one line per figure with its scope, block, clock and as-of. */
export function buildReportCsv(report: Pick<HikuStoredReport, 'kind' | 'data'> & { params?: unknown }): string {
  const lines: string[] = [HIKU_REPORT_CSV_COLUMNS.map(reportCsvCell).join(',')];
  const title = reportTitle(report.kind, report.data.range.from, report.data.range.to);
  const scope = reportScope(report);
  for (const block of blocksOf(report.data)) {
    const text = Object.prototype.hasOwnProperty.call(HIKU_REPORT_BLOCKS, block.source) ? HIKU_REPORT_BLOCKS[block.source] : null;
    if (!text) continue;
    const asOf = asOfLine(block);
    for (const row of block.rows) {
      const label = labelOf(row.key);
      if (!label) continue;
      const cells = [
        title,
        scope.phrase,
        scope.id ?? '',
        report.data.range.from,
        report.data.range.to,
        text.heading,
        text.note,
        asOf,
        label,
        row.value === null ? '' : String(row.value),
        row.kind === 'ratio' && row.numerator !== null && row.numerator !== undefined ? String(row.numerator) : '',
        row.kind === 'ratio' && row.denominator !== null && row.denominator !== undefined ? String(row.denominator) : '',
      ];
      lines.push(cells.map(reportCsvCell).join(','));
    }
  }
  return `${CSV_BOM}${lines.join('\r\n')}\r\n`;
}

/** The fixed filename of a report's CSV (from its validated UUID; never anything a person chose). */
export function reportCsvFilename(id: string): string {
  return `hiku-report-${id}.csv`;
}

/** The print view: plain data (fixed sentences, scope, blocks with clock and as-of lines). No HTML. */
export function buildReportPrint(report: HikuStoredReport): Record<string, unknown> {
  const card = buildReportCard(report);
  return {
    report_id: report.id,
    kind: report.kind,
    title: card.title,
    scope: card.scope,
    scope_id: card.scope_id,
    from: report.data.range.from,
    to: report.data.range.to,
    generated_at: report.generatedAt,
    lines: [HIKU_REPORT_PRINT_TEXT.generated.replace('{generated}', istStamp(report.generatedAt))],
    blocks: card.blocks,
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

/** The instant today's IST day began. */
export function istDayStartMs(nowMs: number): number {
  return Math.floor((nowMs + 330 * 60 * 1000) / 86_400_000) * 86_400_000 - 330 * 60 * 1000;
}
