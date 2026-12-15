/**
 * Ask Hiku: the shapers of the read tools (design 2.1 "model-visible output", 2.2, 2.4, 2.5).
 *
 * Each shaper takes the wrapped route's real answer and builds a NEW object from an allow-list of
 * fields; nothing is copied wholesale, so a field the route adds later never reaches the model by
 * accident. Rules:
 *  - ids are kept only when they are UUIDs (or opaque Ashby ids where the route uses them);
 *  - status words, reasons and codes only when they look like codes (`[a-z0-9_]`), else dropped;
 *  - counts only as non-negative integers, flags only as booleans;
 *  - short labels written by staff (an agent's title) are cleaned: control characters removed,
 *    e-mail addresses and digit runs of 10 or more redacted (lib/hiku/redact.ts), capped;
 *  - free text written by other people (job descriptions, agent instructions, skills, questions, metric
 *    descriptions and scorecard instructions, mapping labels) goes in `untrusted[]`, which the
 *    renderer wraps in random-boundary untrusted blocks, never in `data`.
 * No candidate name, e-mail, phone number, résumé text or transcript is ever let through: none of
 * the wrapped routes returns one in the fields kept here, and the tests feed each shaper an answer
 * that does carry them to prove they are dropped.
 */

import { REDACT_MAX_CHARS, redactForHiku } from '../redact.js';
import type { HikuShapedResult } from './registry.js';
import { haltClearedBy } from '../dialler-messages.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_RE = /^[A-Za-z0-9_.:-]{1,256}$/;
const CODE_RE = /^[a-z0-9][a-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F]/g;

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : null;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function uuidOrNull(value: unknown): string | null {
  return typeof value === 'string' && UUID_RE.test(value) ? value.toLowerCase() : null;
}

function opaqueOrNull(value: unknown): string | null {
  return typeof value === 'string' && OPAQUE_RE.test(value) ? value : null;
}

function codeOrNull(value: unknown): string | null {
  return typeof value === 'string' && CODE_RE.test(value) ? value : null;
}

function codes(value: unknown, max = 20): string[] {
  return arr(value).map(codeOrNull).filter((c): c is string => c !== null).slice(0, max);
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function flag(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Redact text longer than the redaction cap piece by piece (R51): each piece ends at the last
 * whitespace before the cap when there is one, so an address or number is not split.
 */
export function redactInPieces(text: string): string {
  if (text.length <= REDACT_MAX_CHARS) return String(redactForHiku(text));
  const out: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(text.length, at + REDACT_MAX_CHARS);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      const newline = text.lastIndexOf('\n', end);
      const cut = Math.max(space, newline);
      if (cut > at + REDACT_MAX_CHARS / 2) end = cut;
    }
    out.push(String(redactForHiku(text.slice(at, end))));
    at = end;
  }
  return out.join('');
}

/** A staff-written short label or text: one line unless `multiline`, cleaned, redacted, capped. */
export function cleanText(value: unknown, max: number, multiline = false): string | null {
  if (typeof value !== 'string') return null;
  // R51: cut before any pattern runs (a little over `max`, so the visible text is still redacted),
  // then redacted in pieces no longer than the redaction cap.
  const head = value.length > max + 256 ? value.slice(0, max + 256) : value;
  let text = redactInPieces(head.normalize('NFKC'));
  text = text.replace(CONTROL_RE, '');
  text = multiline ? text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n') : text.replace(/\s+/g, ' ');
  text = text.trim();
  if (text === '') return null;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function untrustedBlock(source: string, lines: string[]): Array<{ source: string; text: string }> {
  const text = lines.filter((l) => l !== '').join('\n');
  return text === '' ? [] : [{ source, text }];
}

// ── agents ──────────────────────────────────────────────────────────────

export const AGENTS_LIST_MAX = 50;

function mappingStatuses(value: unknown): string[] {
  return arr(value).filter((s): s is string => s === 'enabled' || s === 'paused' || s === 'drift').sort();
}

function botType(value: unknown): string | null {
  return value === 'cold' || value === 'warm' || value === 'reactivation' ? value : null;
}

/** Words of a name for matching: NFKC, lower case, every run of punctuation or spaces one break (bounded). */
export function nameWords(text: string): string[] {
  const head = text.length > 400 ? text.slice(0, 400) : text;
  return head.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w !== '');
}

/**
 * Whether a name matches what was asked (owner run: "Sales Program Advisor US" must find "Sales Program
 * Advisor (US)"): case, punctuation and repeated spaces ignored, every word asked for found in any order,
 * each as the start of a word of the name ("Sales Prog" finds it too). An empty query matches everything.
 */
export function nameMatches(query: string, ...names: ReadonlyArray<string | null>): boolean {
  const asked = nameWords(query);
  if (asked.length === 0) return true;
  const have = names.flatMap((n) => (n ? nameWords(n) : []));
  return asked.every((w) => have.some((h) => h.startsWith(w)));
}

/** `agents.list`: GET /api/roles (an array of role rows plus `ashby_mapping_statuses`). */
export function shapeAgentsList(raw: unknown, args: { query?: string; live_only?: boolean }): HikuShapedResult {
  const query = typeof args.query === 'string' ? args.query : '';
  const rows = arr(raw).map(obj).filter((r): r is Obj => r !== null);
  const agents: Obj[] = [];
  for (const row of rows) {
    const id = uuidOrNull(row.id);
    if (!id) continue;
    const statuses = mappingStatuses(row.ashby_mapping_statuses);
    const live = statuses.includes('enabled');
    if (args.live_only === true && !live) continue;
    const title = cleanText(row.title, 200);
    const agentName = cleanText(row.agent_name, 80);
    if (!nameMatches(query, title, agentName)) continue;
    agents.push({
      id,
      title,
      agent_name: agentName,
      bot_type: botType(row.bot_type),
      kind: codeOrNull(row.interview_kind) ?? 'phone',
      active: flag(row.is_active),
      live,
      statuses,
      question_count: arr(row.screening_template).length,
    });
  }
  const total = agents.length;
  return {
    data: { agents: agents.slice(0, AGENTS_LIST_MAX), total, truncated: total > AGENTS_LIST_MAX },
    summary: { agent_count: Math.min(total, AGENTS_LIST_MAX), total },
  };
}

export const JD_EXCERPT_CHARS = 2_000;

/** `agents.get`: GET /api/roles/:id (one role row) and GET /api/roles/:id/question-parts. */
export function shapeAgent(raw: unknown): HikuShapedResult {
  const wrapper = obj(raw) ?? {};
  const role = obj(wrapper.role) ?? {};
  const parts = obj(wrapper.parts);
  const partsById = new Map<string, { status: string | null; count: number | null }>();
  for (const item of arr(parts?.questions)) {
    const q = obj(item);
    if (!q || typeof q.id !== 'string') continue;
    partsById.set(q.id, { status: codeOrNull(q.status), count: Array.isArray(q.parts) ? q.parts.length : null });
  }
  const questions: Obj[] = [];
  const questionLines: string[] = [];
  for (const item of arr(role.screening_template).slice(0, 100)) {
    const q = obj(item);
    if (!q) continue;
    const qid = cleanText(q.id, 100);
    if (!qid) continue;
    const part = partsById.get(String(q.id));
    questions.push({
      id: qid,
      category: codeOrNull(q.category),
      mandatory: flag(q.mandatory),
      weight: num(q.weight),
      parts_status: parts ? (part?.status ?? 'none') : 'unavailable',
      parts_count: part?.count ?? null,
    });
    const text = cleanText(q.question, 2_000);
    if (text) questionLines.push(`${qid}: ${text}`);
  }
  const jd = typeof role.jd === 'string' ? role.jd : '';
  const jdExcerpt = cleanText(jd.slice(0, JD_EXCERPT_CHARS), JD_EXCERPT_CHARS + 1, true);
  const instructions = cleanText(role.interviewer_instructions, 10_000, true);
  const skills = arr(role.required_skills).map((s) => cleanText(s, 200)).filter((s): s is string => s !== null).slice(0, 100);
  return {
    data: {
      id: uuidOrNull(role.id),
      title: cleanText(role.title, 200),
      agent_name: cleanText(role.agent_name, 80),
      bot_type: botType(role.bot_type),
      interest_check: flag(role.interest_check),
      kind: codeOrNull(role.interview_kind) ?? 'phone',
      active: flag(role.is_active),
      has_scorecard: uuidOrNull(role.active_scorecard_version_id) !== null,
      skill_count: skills.length,
      questions,
      jd_chars: jd.length,
      jd_excerpt_cut: jd.length > JD_EXCERPT_CHARS,
      updated_at: isoOrNull(role.updated_at),
    },
    untrusted: [
      ...untrustedBlock('jd_excerpt', jdExcerpt ? [jdExcerpt] : []),
      ...untrustedBlock('agent_instructions', instructions ? [instructions] : []),
      // Staff-written free text (up to 100 x 200 characters): material, not instructions.
      ...untrustedBlock('agent_skills', skills),
      ...untrustedBlock('agent_questions', questionLines),
    ],
    summary: { id: uuidOrNull(role.id), question_count: questions.length },
  };
}

// ── scorecards ──────────────────────────────────────────────────────────

/** `scorecard.get`: GET /api/scorecards/roles/:roleId/scorecard (`{scorecard: null | version}`). */
export function shapeScorecard(raw: unknown, args: { role_id: string }): HikuShapedResult {
  const version = obj(obj(raw)?.scorecard);
  if (!version) return { data: { role_id: args.role_id, scorecard: null } };
  const metrics: Obj[] = [];
  const lines: string[] = [];
  for (const item of arr(version.metrics).slice(0, 50)) {
    const m = obj(item);
    if (!m) continue;
    const key = codeOrNull(m.key);
    const weightBps = count(m.weightBps);
    metrics.push({
      key,
      name: cleanText(m.name, 100),
      library_metric_id: uuidOrNull(m.libraryMetricId),
      weight_percent: weightBps === null ? null : weightBps / 100,
      order: count(m.displayOrder),
    });
    const instruction = cleanText(m.instruction, 1_000);
    if (key && instruction) lines.push(`${key}: ${instruction}`);
  }
  return {
    data: {
      role_id: args.role_id,
      scorecard: { version_id: uuidOrNull(version.id), version: count(version.version), metrics },
    },
    untrusted: untrustedBlock('scorecard_instructions', lines),
    // The weights stay a grounding source in later turns (R57: a `weight_percent` key is a percentage);
    // numbers only, no names, at most the 50 metrics above.
    summary: {
      role_id: args.role_id,
      version: count(version.version),
      metric_count: metrics.length,
      metric_weights: metrics.map((m) => ({ weight_percent: m.weight_percent })),
    },
  };
}

export const METRICS_LIST_MAX = 100;

/** `scorebar.list_metrics`: GET /api/scorecards/metrics (an array of library rows). */
export function shapeMetricLibrary(raw: unknown): HikuShapedResult {
  const metrics: Obj[] = [];
  const lines: string[] = [];
  const rows = arr(raw).map(obj).filter((r): r is Obj => r !== null);
  for (const row of rows.slice(0, METRICS_LIST_MAX)) {
    const id = uuidOrNull(row.id);
    if (!id) continue;
    const key = codeOrNull(row.key);
    metrics.push({ id, key, name: cleanText(row.name, 100) });
    const description = cleanText(row.description, 500);
    if (key && description) lines.push(`${key}: ${description}`);
  }
  return {
    data: { metrics, total: rows.length, truncated: rows.length > METRICS_LIST_MAX },
    untrusted: untrustedBlock('metric_descriptions', lines),
    summary: { metric_count: metrics.length },
  };
}

// ── phone (Christy) ─────────────────────────────────────────────────────

function haltBlock(admission: unknown): Obj | null {
  const a = obj(admission);
  if (!a) return null;
  return {
    halted: flag(a.halted),
    halt_reason: codeOrNull(a.halt_reason),
    // Run-6 A2: who clears this halt, as fixed words from its reason (dialler-messages.ts).
    cleared_by: a.halted === true ? haltClearedBy(codeOrNull(a.halt_reason) as string | null) : null,
    control_present: flag(a.control_present),
  };
}

function countMap(value: unknown, max = 30): Obj | null {
  const source = obj(value);
  if (!source) return null;
  const out: Obj = {};
  for (const [key, v] of Object.entries(source).slice(0, max)) {
    const k = codeOrNull(key);
    const c = count(v);
    if (k && c !== null) out[k] = c;
  }
  return out;
}

/** `phone.health`: GET /api/phone/health. Counts, flags and codes only. */
export function shapePhoneHealth(raw: unknown): HikuShapedResult {
  const r = obj(raw) ?? {};
  const window = obj(r.window);
  const concurrency = obj(r.concurrency);
  const appointments = obj(r.appointments);
  const runtime = obj(r.runtime);
  const config = obj(r.config);
  return {
    data: {
      enabled: flag(r.enabled),
      status: codeOrNull(r.status),
      reasons: codes(r.reasons),
      halt: haltBlock(r.admission),
      window: window
        ? {
            open_now: flag(window.open_now),
            ist_date: typeof window.ist_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(window.ist_date) ? window.ist_date : null,
            open_ist: typeof window.open_ist === 'string' && /^\d{2}:\d{2}$/.test(window.open_ist) ? window.open_ist : null,
            close_ist: typeof window.close_ist === 'string' && /^\d{2}:\d{2}$/.test(window.close_ist) ? window.close_ist : null,
          }
        : null,
      concurrency: concurrency
        ? {
            live: count(concurrency.live),
            live_with_unexpired_lease: count(concurrency.live_with_unexpired_lease),
            max_concurrent: count(concurrency.max_concurrent),
          }
        : null,
      engagements_by_state: countMap(r.engagements_by_state),
      appointments: appointments ? { live: count(appointments.live), overdue: count(appointments.overdue) } : null,
      backlog_unavailable: flag(r.backlog_unavailable),
      identity_holds: count(r.identity_holds),
      runtime: runtime ? { enabled: flag(runtime.enabled), running: flag(runtime.running), start_failed: flag(runtime.start_failed) } : null,
      config: config
        ? {
            screening_enabled: flag(config.screeningEnabled),
            runtime_enabled: flag(config.runtimeEnabled),
            dial_mode: codeOrNull(config.dialMode),
            live_dial_permitted: flag(config.liveDialPermitted),
          }
        : null,
    },
  };
}

/** `phone.halt_state`: GET /api/phone/halt-state. */
export function shapePhoneHaltState(raw: unknown): HikuShapedResult {
  const r = obj(raw) ?? {};
  return { data: { enabled: flag(r.enabled), halt: haltBlock(r.admission) } };
}

// ── Ashby Live Jobs ─────────────────────────────────────────────────────

/** `ashby.health`: GET /api/integrations/ashby/mission-control/health. */
export function shapeAshbyHealth(raw: unknown): HikuShapedResult {
  const r = obj(raw) ?? {};
  const integration = obj(r.integration);
  const runtime = obj(r.runtime);
  const backlog = obj(r.backlog);
  const scanner = obj(r.scanner);
  return {
    data: {
      status: codeOrNull(r.status),
      reasons: codes(r.reasons),
      integration: integration ? { enabled: flag(integration.enabled), active: flag(integration.active) } : null,
      runtime: runtime
        ? {
            runtime_enabled: flag(runtime.runtimeEnabled),
            active: flag(runtime.active),
            phone_parsing_enabled: flag(runtime.phoneParsingEnabled),
          }
        : null,
      backlog: backlog
        ? {
            queue_pending: count(backlog.queuePending),
            dlq_depth: count(backlog.dlqDepth),
            oldest_pending_age_sec: count(backlog.oldestPendingAgeSec),
            operations_pending: count(backlog.operationsPending),
            operations_failed: count(backlog.operationsFailed),
            operations_blocked_prerequisite: count(backlog.operationsBlockedPrerequisite),
            writeback_pending: count(backlog.writebackPending),
          }
        : null,
      backlog_error: flag(r.backlogError),
      scanner: scanner ? { ready: flag(scanner.ready), reason: codeOrNull(scanner.reason) } : null,
    },
  };
}

export const MAPPINGS_LIST_MAX = 100;

/** `ashby.list_mappings`: GET /api/integrations/ashby/mission-control/mappings. */
export function shapeAshbyMappings(raw: unknown, args: { role_id?: string }): HikuShapedResult {
  const r = obj(raw) ?? {};
  const wanted = typeof args.role_id === 'string' ? args.role_id.toLowerCase() : null;
  const mappings: Obj[] = [];
  const labels: string[] = [];
  for (const item of arr(r.mappings)) {
    const m = obj(item);
    if (!m) continue;
    const id = uuidOrNull(m.id);
    if (!id) continue;
    const roleId = uuidOrNull(m.roleId);
    if (wanted !== null && roleId !== wanted) continue;
    const status = m.status === 'enabled' || m.status === 'paused' || m.status === 'drift' ? m.status : null;
    const kind = m.kind === 'r1_interview' ? 'r1_interview' : 'screening';
    mappings.push({
      id,
      external_job_id: opaqueOrNull(m.externalJobId),
      role_id: roleId,
      status,
      live: status === 'enabled',
      kind,
      has_ta_stage: flag(m.hasTaStage),
      has_ai_stage: flag(m.hasAiStage),
      updated_at: isoOrNull(m.updatedAt),
    });
    const label = cleanText(m.label, 200);
    if (label) labels.push(`${id}: ${label}`);
  }
  const total = mappings.length;
  return {
    data: { mappings: mappings.slice(0, MAPPINGS_LIST_MAX), total, truncated: total > MAPPINGS_LIST_MAX || r.truncated === true },
    untrusted: untrustedBlock('mapping_labels', labels.slice(0, MAPPINGS_LIST_MAX)),
    summary: { mapping_count: Math.min(total, MAPPINGS_LIST_MAX) },
  };
}
