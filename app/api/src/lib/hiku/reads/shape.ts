/**
 * Ask Hiku reads: what the model sees of a db.query or ashby.read answer, and what is stored.
 *
 * Structured fields (ids, numbers, flags, dates, statuses, names, short codes) go in `data`: they are
 * this turn's tool data, so their figures count as grounded (the numbers guard reads `data`). Text people
 * wrote goes ONLY in untrusted blocks, with a fixed source name, never in `data`:
 *   database_text   db.query: a value of a free-text column of the catalogue (catalog.ts `freeText`: a JD,
 *                   a resume, a transcript, a note, the scorer's reasons), and ANY value that is a JSON
 *                   object or array, or a string longer than 120 characters or with a line break,
 *                   whatever its column is called (an alias cannot smuggle text into `data`);
 *   ashby_notes     ashby.read: a candidate note's content;
 *   ashby_feedback  ashby.read: the answers of a feedback form.
 * In `data` such a value is replaced by HIKU_TEXT_MARKER. These are the sources whose numbers a quote may
 * use (the candidate-text pool of the numbers guard).
 *
 * Stored (`summary`): counts and flags only. The rows and the answers are never stored or logged.
 */

import { HIKU_READ_FREE_TEXT_COLUMNS } from './catalog.js';
import type { HikuShapedResult } from '../tools/registry.js';

export const HIKU_TEXT_MARKER = '[text: see the untrusted block]';
/** The untrusted sources these tools produce. */
export const HIKU_READ_TEXT_SOURCES: readonly string[] = Object.freeze(['database_text', 'ashby_notes', 'ashby_feedback']);
const LONG_TEXT = 120;

function isFreeValue(column: string, value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (HIKU_READ_FREE_TEXT_COLUMNS.has(column)) return true;
  if (typeof value === 'object') return true;
  return typeof value === 'string' && (value.length > LONG_TEXT || /[\r\n]/.test(value));
}

/** db.query: rows split into structured data and one `database_text` block. */
export function shapeDbAnswer(raw: unknown): HikuShapedResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rows = Array.isArray(r.rows) ? (r.rows as Array<Record<string, unknown>>) : [];
  const columns = Array.isArray(r.columns) ? (r.columns as unknown[]).filter((c): c is string => typeof c === 'string') : [];
  const texts: Array<{ row: number; column: string; text: unknown }> = [];
  const structured = rows.map((row, i) => {
    const out: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(row ?? {})) {
      if (isFreeValue(column, value)) {
        texts.push({ row: i + 1, column, text: value });
        out[column] = HIKU_TEXT_MARKER;
      } else {
        out[column] = value;
      }
    }
    return out;
  });
  const meta = { row_count: structured.length, more: r.more === true, cut: r.cut === true };
  return {
    data: { columns, ...meta, rows: structured },
    ...(texts.length > 0 ? { untrusted: [{ source: 'database_text', text: JSON.stringify(texts) }] } : {}),
    summary: { ...meta, column_count: columns.length },
  };
}

/** ashby.read: note contents and feedback answers moved to their own untrusted blocks. */
export function shapeAshbyAnswer(raw: unknown): HikuShapedResult {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const notes: Array<{ note: number; content: unknown }> = [];
  const answers: Array<{ feedback: number; answers: unknown }> = [];
  const items = Array.isArray(r.items) ? (r.items as Array<Record<string, unknown>>) : null;
  const mapItem = (item: Record<string, unknown>, i: number): Record<string, unknown> => {
    const out = { ...item };
    if (r.op === 'candidate_notes' && out.content !== null && out.content !== undefined) {
      notes.push({ note: i + 1, content: out.content });
      out.content = HIKU_TEXT_MARKER;
    }
    if (r.op === 'application_feedback' && out.answers !== null && out.answers !== undefined) {
      answers.push({ feedback: i + 1, answers: out.answers });
      out.answers = HIKU_TEXT_MARKER;
    }
    return out;
  };
  const data: Record<string, unknown> = { op: typeof r.op === 'string' ? r.op : null };
  if (items) {
    data.items = items.map(mapItem);
    data.count = items.length;
    data.more = r.more === true;
  }
  if (r.item && typeof r.item === 'object') data.item = r.item;
  const untrusted: Array<{ source: string; text: string }> = [];
  if (notes.length > 0) untrusted.push({ source: 'ashby_notes', text: JSON.stringify(notes) });
  if (answers.length > 0) untrusted.push({ source: 'ashby_feedback', text: JSON.stringify(answers) });
  return {
    data,
    ...(untrusted.length > 0 ? { untrusted } : {}),
    summary: { op: data.op, count: items ? items.length : data.item ? 1 : 0, more: r.more === true },
  };
}
