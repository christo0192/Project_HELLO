/**
 * Ask Hiku reads: what the model sees of a db.query or ashby.read answer, and what is stored.
 *
 * Only an EXPLICIT list of structured fields goes in `data` (security review S4): ids, codes and enums,
 * numbers, dates and times, booleans, staff-written agent titles, and the aggregates and buckets the compiler
 * makes. Their figures count as grounded (the numbers guard reads `data`). Every other string, names, e-mails
 * and phones included, and all text people wrote, reaches the model only in an untrusted block, with a fixed
 * source name, and in `data` its place holds HIKU_TEXT_MARKER:
 *   database_text   db.query: each column the compiler classed `untrusted` or `free` (reads/query.ts
 *                   `columnClass`: the catalogue's free-text columns, JSON, and every text column not listed as
 *                   structured);
 *   ashby_profile   ashby.read: names, titles, companies, places, sources, tag titles, stage titles;
 *   ashby_notes     ashby.read: a candidate note's content;
 *   ashby_feedback  ashby.read: the answers of a feedback form.
 * These sources are in the numbers guard's context pool (tools/candidate-shapers.ts CANDIDATE_TEXT_SOURCES): a
 * figure quoted from them is grounded only in its own context, never a score or a count.
 *
 * Stored (`summary`): counts and flags only. The rows and the answers are never stored or logged.
 */

import type { HikuShapedResult } from '../tools/registry.js';

export const HIKU_TEXT_MARKER = '[text: see the untrusted block]';
/** The most of one untrusted block a step shows (config context.untrustedMaxChars; a test holds them equal). */
export const HIKU_UNTRUSTED_SHOWN_MAX = 30_000;
/** The untrusted sources these tools produce. */
export const HIKU_READ_TEXT_SOURCES: readonly string[] = Object.freeze(['database_text', 'ashby_profile', 'ashby_notes', 'ashby_feedback']);

/** db.query: rows split into structured data and one `database_text` block, by the compiler's column classes. */
export function shapeDbAnswer(raw: unknown): HikuShapedResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rows = Array.isArray(r.rows) ? (r.rows as Array<Record<string, unknown>>) : [];
  const described = Array.isArray(r.columns) ? (r.columns as Array<{ name?: unknown; class?: unknown }>) : [];
  const structured = new Set(described.filter((c) => c && c.class === 'structured' && typeof c.name === 'string').map((c) => c.name as string));
  const columns = described.map((c) => (typeof c?.name === 'string' ? c.name : '')).filter((n) => n !== '');
  const texts: Array<{ row: number; column: string; text: unknown }> = [];
  const data = rows.map((row, i) => {
    const out: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(row ?? {})) {
      // Fail closed: a column the compiler did not class as structured is text, whatever its value.
      if (structured.has(column) && (value === null || typeof value !== 'object')) {
        out[column] = value;
      } else if (value === null || value === undefined) {
        out[column] = null;
      } else {
        texts.push({ row: i + 1, column, text: value });
        out[column] = HIKU_TEXT_MARKER;
      }
    }
    return out;
  });
  const meta = { row_count: data.length, more: r.more === true, cut: r.cut === true };
  const textBlock = texts.length > 0 ? JSON.stringify(texts) : '';
  // Calibration slice 3 review: the step shows at most HIKU_UNTRUSTED_SHOWN_MAX characters of an untrusted block;
  // a longer one is cut there, so the structured part says so (the model then reads the rest in smaller batches).
  const textCut = textBlock.length > HIKU_UNTRUSTED_SHOWN_MAX ? { text_cut: true, text_note: 'the text block is longer than one step shows: read the rows past the cut again in smaller batches' } : {};
  return {
    data: { columns, ...meta, ...textCut, rows: data },
    ...(texts.length > 0 ? { untrusted: [{ source: 'database_text', text: textBlock }] } : {}),
    summary: { ...meta, ...(textBlock.length > HIKU_UNTRUSTED_SHOWN_MAX ? { text_cut: true } : {}), column_count: columns.length },
  };
}

/** Ashby fields that are structure (ids, codes, enums, dates, counts, flags): kept in `data` (review S4). */
const ASHBY_STRUCTURED_KEYS: ReadonlySet<string> = new Set([
  'op', 'id', 'status', 'type', 'order', 'stage_id', 'stage_number', 'interview_stage_id', 'interview_id', 'created_at',
  'updated_at', 'archived_at', 'entered_at', 'left_at', 'start', 'end', 'submitted_at', 'opened_at', 'closed_at',
  'private', 'interviewers', 'employment_type', 'count', 'more', 'withheld_for_appeal', 'some_records_hidden',
  'private_notes', 'current_stage', 'job', 'candidate', 'archive_reason', 'events', 'item', 'items',
]);
const CODE_RE = /^[A-Za-z0-9_:.+-]{0,64}$/;

/** ashby.read: structured fields stay data; every other string goes to an untrusted block (S4). */
export function shapeAshbyAnswer(raw: unknown): HikuShapedResult {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const profile: Array<{ path: string; text: string }> = [];
  const notes: Array<{ note: number; content: unknown }> = [];
  const answers: Array<{ feedback: number; answers: unknown }> = [];
  const walk = (value: unknown, path: string, key: string, depth: number): unknown => {
    if (depth > 6) return null;
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (ASHBY_STRUCTURED_KEYS.has(key) && CODE_RE.test(value)) return value;
      profile.push({ path, text: value });
      return HIKU_TEXT_MARKER;
    }
    if (Array.isArray(value)) return value.slice(0, 200).map((v, i) => walk(v, `${path}[${i + 1}]`, key, depth + 1));
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = walk(v, path ? `${path}.${k}` : k, k, depth + 1);
      return out;
    }
    return null;
  };
  const items = Array.isArray(r.items) ? (r.items as Array<Record<string, unknown>>) : null;
  const pre = (item: Record<string, unknown>, i: number): Record<string, unknown> => {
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
    data.items = items.map((item, i) => {
      const shaped = walk(pre(item, i), `item ${i + 1}`, 'item', 0) as Record<string, unknown>;
      // The markers put in place of a note or the answers are ours, not Ashby text.
      if (shaped && r.op === 'candidate_notes' && item.content !== null && item.content !== undefined) shaped.content = HIKU_TEXT_MARKER;
      if (shaped && r.op === 'application_feedback' && item.answers !== null && item.answers !== undefined) shaped.answers = HIKU_TEXT_MARKER;
      return shaped;
    });
    data.count = items.length;
    data.more = r.more === true;
  }
  if (r.item && typeof r.item === 'object') data.item = walk(r.item, 'item', 'item', 0);
  for (const flag of ['withheld_for_appeal', 'some_records_hidden', 'private_notes'] as const) {
    if (typeof r[flag] === 'boolean' || typeof r[flag] === 'number') data[flag] = r[flag];
  }
  const filtered = profile.filter((p) => p.text !== HIKU_TEXT_MARKER);
  const untrusted: Array<{ source: string; text: string }> = [];
  if (filtered.length > 0) untrusted.push({ source: 'ashby_profile', text: JSON.stringify(filtered) });
  if (notes.length > 0) untrusted.push({ source: 'ashby_notes', text: JSON.stringify(notes) });
  if (answers.length > 0) untrusted.push({ source: 'ashby_feedback', text: JSON.stringify(answers) });
  return {
    data,
    ...(untrusted.length > 0 ? { untrusted } : {}),
    summary: { op: data.op, count: items ? items.length : data.item ? 1 : 0, more: r.more === true },
  };
}
