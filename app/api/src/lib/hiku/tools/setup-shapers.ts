/**
 * Ask Hiku: the shapers and read-back comparisons of the setup tools (slice S6; design 2.1, 2.2, 2.8).
 *
 * Shapers build a NEW object from an allow-list (ids, codes, counts, flags, field names); nothing is
 * copied wholesale. The write tools echo back ids and counts only: the model already knows what it
 * sent, and the route's answer (a whole role row with its JD, a whole scorecard with its rubrics) is
 * never passed through. The one tool that returns text written by someone else
 * (`attachments.get_text`, an uploaded JD) puts it in `untrusted[]` only, capped at 30,000
 * characters per read with the cut stated in `data`.
 *
 * Comparisons (design 2.8): the read-back is compared field by field against what was SENT,
 * normalised the same way on both sides (strings trimmed, empty string as null, object keys in
 * canonical order, `undefined` as null), through the canonical hash. A differing field is named with
 * a fixed phrase from this file, never model text.
 */

import { canonicalHash } from '../canonical.js';
import type { HikuVerifyCheckResult } from '../verify.js';
import { redactInPieces, uuidOrNull } from './shapers.js';
import { cutText } from '../attachments.js';
import type { HikuShapedResult } from './registry.js';

type Obj = Record<string, unknown>;

export function obj(value: unknown): Obj | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : null;
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const CODE_RE = /^[a-z0-9][a-z0-9_]{0,63}$/;

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

// ── normalisation and comparison ────────────────────────────────────────

/** The same normalisation for both sides of a comparison (design 2.8). */
export function normalizeForCompare(value: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const t = value.trim();
    return t === '' ? null : t;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((v) => normalizeForCompare(v, depth + 1));
  if (typeof value === 'object') {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value as Obj)) {
      if (k === '__proto__') continue;
      const n = normalizeForCompare(v, depth + 1);
      // An absent optional and a null one read the same.
      if (n !== null) out[k] = n;
    }
    return out;
  }
  return null;
}

export function sameValue(expected: unknown, actual: unknown): boolean {
  try {
    return canonicalHash(normalizeForCompare(expected)) === canonicalHash(normalizeForCompare(actual));
  } catch {
    return false;
  }
}

export function fieldCheck(name: string, field: string, expected: unknown, actual: unknown): HikuVerifyCheckResult {
  return sameValue(expected, actual) ? { name, outcome: 'ok' } : { name, outcome: 'different', field };
}

/** The agent fields a write can send, with the fixed phrase a mismatch names. */
export const AGENT_FIELDS = Object.freeze([
  { key: 'title', name: 'title', field: 'the title' },
  { key: 'agent_name', name: 'agent name', field: 'the agent name' },
  { key: 'jd', name: 'job description', field: 'the job description' },
  { key: 'required_skills', name: 'skills', field: 'the skill list' },
  { key: 'screening_template', name: 'questions', field: 'the question list' },
  { key: 'interviewer_instructions', name: 'instructions', field: 'the instructions' },
  { key: 'interest_check', name: 'interest check', field: 'the interest check' },
  { key: 'bot_type', name: 'bot type', field: 'the bot type' },
] as const);

export type AgentFieldKey = (typeof AGENT_FIELDS)[number]['key'];

/**
 * The interest check the database derives (0169 `roles_bot_type_sync`, on INSERT): `bot_type = 'cold'`
 * when a bot type is given; with none given and the 0168 box not ticked (Hiku never sends it), the
 * column default, false. So: true exactly for 'cold'.
 */
export function mirroredInterestCheck(botType: unknown): boolean {
  return botType === 'cold';
}

/**
 * What a create stores for each field the request carried (routes/roles.ts POST): the defaults the
 * route writes for an absent list or text; agent name and bot type only when sent (absent: not
 * compared); the interest check as the 0169 trigger derives it (R52: never a tool input).
 */
export function expectedAfterCreate(sent: Obj): Partial<Record<AgentFieldKey, unknown>> {
  const out: Partial<Record<AgentFieldKey, unknown>> = {
    title: sent.title,
    jd: sent.jd ?? null,
    required_skills: sent.required_skills ?? [],
    screening_template: sent.screening_template ?? [],
    interviewer_instructions: sent.interviewer_instructions ?? '',
  };
  if (sent.agent_name !== undefined) out.agent_name = sent.agent_name;
  out.interest_check = mirroredInterestCheck(sent.bot_type);
  if (sent.bot_type !== undefined) out.bot_type = sent.bot_type;
  return out;
}

/**
 * What an update stores: exactly the fields the patch carried (routes/roles.ts PUT). The interest
 * check is not compared: on UPDATE the trigger only re-derives it when the bot type CHANGES, and the
 * old value is not known here (R52: compare only what the database is expected to hold).
 */
export function expectedAfterUpdate(sent: Obj): Partial<Record<AgentFieldKey, unknown>> {
  const out: Partial<Record<AgentFieldKey, unknown>> = {};
  for (const f of AGENT_FIELDS) if (f.key !== 'interest_check' && sent[f.key] !== undefined) out[f.key] = sent[f.key];
  return out;
}

/** One check per expected field against the read-back role row. */
export function agentFieldChecks(expected: Partial<Record<AgentFieldKey, unknown>>, role: Obj): HikuVerifyCheckResult[] {
  const checks: HikuVerifyCheckResult[] = [];
  for (const f of AGENT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(expected, f.key)) continue;
    checks.push(fieldCheck(f.name, f.field, expected[f.key], role[f.key]));
  }
  return checks;
}

// ── shapers ─────────────────────────────────────────────────────────────

function sortedKeys(value: unknown): string[] {
  const o = obj(value);
  return o ? Object.keys(o).filter((k) => CODE_RE.test(k) && o[k] !== undefined).sort() : [];
}

/** `agents.create_draft`: the new agent's id and which fields were saved. */
export function shapeCreatedAgent(raw: unknown): HikuShapedResult {
  const r = obj(raw) ?? {};
  const role = obj(r.role) ?? {};
  const sent = obj(r.sent) ?? {};
  const data = {
    role_id: uuidOrNull(role.id),
    saved_fields: sortedKeys(sent),
    jd_from_attachment: r.jd_from_attachment === true,
    question_count: arr(sent.screening_template).length,
    draft: true,
  };
  return { data, summary: data };
}

/** `agents.update`: the agent's id and which fields changed. */
export function shapeUpdatedAgent(raw: unknown, args: { role_id: string }): HikuShapedResult {
  const r = obj(raw) ?? {};
  const data = { role_id: uuidOrNull(obj(r.role)?.id) ?? args.role_id, changed_fields: sortedKeys(r.sent) };
  return { data, summary: data };
}

/** `agents.duplicate`: the copy's id (its text stays out: the source may be someone else's). */
export function shapeDuplicatedAgent(raw: unknown, args: { role_id: string }): HikuShapedResult {
  const r = obj(raw) ?? {};
  const data = { role_id: uuidOrNull(r.id), source_role_id: args.role_id, question_count: arr(r.screening_template).length, draft: true };
  return { data, summary: data };
}

/** `scorebar.create_metric`: the new metric's id and key. */
export function shapeCreatedMetric(raw: unknown): HikuShapedResult {
  const m = obj(obj(raw)?.metric) ?? {};
  const data = { metric_id: uuidOrNull(m.id), key: typeof m.key === 'string' && CODE_RE.test(m.key) ? m.key : null };
  return { data, summary: data };
}

/** `scorecard.preview_weights`: ids, keys and weights only (names, instructions and rubrics dropped). */
export function shapeWeightsPreview(raw: unknown, args: { role_id: string }): HikuShapedResult {
  const metrics: Obj[] = [];
  for (const item of arr(obj(raw)?.metrics).slice(0, 20)) {
    const m = obj(item);
    if (!m) continue;
    const bps = count(m.weightBps);
    metrics.push({
      id: uuidOrNull(m.id),
      library_metric_id: uuidOrNull(m.libraryMetricId),
      key: typeof m.key === 'string' && CODE_RE.test(m.key) ? m.key : null,
      weight_bps: bps,
      weight_percent: bps === null ? null : bps / 100,
      display_order: count(m.displayOrder),
    });
  }
  return { data: { role_id: args.role_id, saved: false, metrics }, summary: { role_id: args.role_id, metric_count: metrics.length } };
}

/** `scorecard.set`: the new version's id and size. */
export function shapeScorecardSet(raw: unknown, args: { role_id: string }): HikuShapedResult {
  const v = obj(obj(obj(raw)?.scorecard)?.scorecard) ?? {};
  const data = { role_id: args.role_id, version_id: uuidOrNull(v.id), version: count(v.version), metric_count: arr(v.metrics).length };
  return { data, summary: data };
}

export const JD_SHOWN_MAX_CHARS = 30_000;

/** The file type the model may know (R54: never the file's name). */
function fileKind(mime: unknown): string {
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (mime === 'text/plain') return 'text';
  return 'file';
}

/**
 * `attachments.get_text`: the JD as untrusted text, at most 30,000 characters per read (cut without
 * splitting a character), with e-mail addresses and phone-like numbers masked by the linear masker
 * (R55; it runs on the cut text, in bounded pieces).
 */
export function shapeAttachmentText(raw: unknown): HikuShapedResult {
  const a = obj(raw) ?? {};
  const text = typeof a.text === 'string' ? a.text : '';
  const cut = cutText(text, JD_SHOWN_MAX_CHARS);
  const shown = cut === '' ? '' : redactInPieces(cut);
  const stored = text.length;
  const total = count(a.text_chars) ?? stored;
  const data = {
    attachment_id: uuidOrNull(a.id),
    file_type: fileKind(a.mime),
    chars: stored,
    shown_chars: cut.length,
    cut_for_this_read: stored > cut.length,
    cut_at_upload: total > stored,
  };
  return {
    data,
    untrusted: shown === '' ? [] : [{ source: 'jd', text: shown }],
    summary: { attachment_id: data.attachment_id, chars: stored, shown_chars: cut.length },
  };
}
