/**
 * Ask Hiku (M047): every card is checked in full before it is drawn (review round 2, finding 9). A card
 * whose fields are not exactly what this page draws (a wrong type, an array of the wrong things, an
 * unknown state word, a number that is not finite) is `null`, and the page shows a neutral notice
 * instead. Nothing here throws. Every string the card shows is cleaned (text.ts).
 *
 * The confirmation card is the API's pending card (`{id, tool, label, preview, preview_hash, expires_at,
 * state}`, types.ts); the engine's earlier shape (`type: 'confirm'`, `pending_action_id`) is read too.
 */
import { parseEmailDraftCard, type HikuEmailDraftCard } from './email-draft';
import { cleanLine } from './text';
import type {
  HikuActionState,
  HikuAgentDraftCard,
  HikuDigestCard,
  HikuDigestCode,
  HikuFact,
  HikuReportBlock,
  HikuReportCard,
  HikuReportPrint,
  HikuAttachmentCard,
  HikuTestCallCard,
  HikuUnresolvedCard,
  HikuVerifyCard,
} from './types';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const nonEmpty = (v: unknown): v is string => str(v) && v.trim() !== '';
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const dateText = (v: unknown): v is string => str(v) && !Number.isNaN(Date.parse(v));
const optional = <T>(v: unknown, check: (x: unknown) => x is T): boolean => v === undefined || v === null || check(v);

const ACTION_STATES: ReadonlySet<string> = new Set([
  'pending',
  'confirmed',
  'declined',
  'expired',
  'executed',
  'failed',
  'superseded',
  'unknown',
  'already_done',
]);

/** The confirmation card as the page draws it. */
export interface ConfirmCardData {
  id: string;
  tool: string;
  label: string;
  preview: { title: string | null; facts: HikuFact[]; lines: string[] };
  preview_hash: string;
  expires_at: string;
  /** The server's state when the card carries one. */
  state: HikuActionState | null;
  /** With state `already_done`: the guard's code, when the server sent one. */
  code: string | null;
}

export type ParsedCard =
  | { kind: 'confirm'; card: ConfirmCardData }
  | { kind: 'agent_draft'; card: HikuAgentDraftCard }
  | { kind: 'test_call'; card: HikuTestCallCard }
  | { kind: 'report'; card: HikuReportCard }
  | { kind: 'digest'; card: HikuDigestCard }
  | { kind: 'verify'; card: HikuVerifyCard }
  | { kind: 'unresolved'; card: HikuUnresolvedCard }
  | { kind: 'attachment'; card: HikuAttachmentCard }
  | { kind: 'email_draft'; card: HikuEmailDraftCard };

function facts(raw: unknown): HikuFact[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: HikuFact[] = [];
  for (const f of raw) {
    if (!isObj(f) || !str(f.label) || !str(f.value)) return null;
    out.push({ label: cleanLine(f.label), value: cleanLine(f.value) });
  }
  return out;
}

function strings(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every(str)) return null;
  return (raw as string[]).map(cleanLine);
}

/** The pending card (or the engine's confirm card), else null. */
export function parseConfirmCard(raw: unknown): ConfirmCardData | null {
  if (!isObj(raw)) return null;
  const id = nonEmpty(raw.id) ? raw.id : nonEmpty(raw.pending_action_id) ? raw.pending_action_id : null;
  if (!id || !str(raw.tool) || !nonEmpty(raw.label) || !nonEmpty(raw.preview_hash) || !dateText(raw.expires_at)) return null;
  if (raw.state !== undefined && raw.state !== null && !(str(raw.state) && ACTION_STATES.has(raw.state))) return null;
  const preview = raw.preview === undefined || raw.preview === null ? {} : raw.preview;
  if (!isObj(preview)) return null;
  if (!optional(preview.title, str)) return null;
  const f = facts(preview.facts);
  const l = strings(preview.lines);
  if (!f || !l) return null;
  const title = str(preview.title) ? cleanLine(preview.title) : '';
  return {
    id,
    tool: raw.tool,
    label: cleanLine(raw.label),
    preview: { title: title || null, facts: f, lines: l },
    preview_hash: raw.preview_hash,
    expires_at: raw.expires_at,
    state: str(raw.state) ? (raw.state as HikuActionState) : null,
    code: raw.state === 'already_done' && str(raw.code) && /^[a-z][a-z0-9_]{0,63}$/.test(raw.code) ? raw.code : null,
  };
}

/** The element id of a confirmation card, for a link from the notice about it. */
export function confirmCardAnchor(actionId: string): string {
  return `hiku-card-${actionId.replace(/[^A-Za-z0-9_-]/g, '')}`;
}

/** Is this card a confirmation card (by its type, or by the pending card's fields)? */
function looksLikeConfirm(raw: Obj): boolean {
  return raw.type === 'confirm' || (raw.type === undefined && 'preview_hash' in raw);
}

const DRAFT_STATUS = new Set(['draft', 'saved', 'live']);
const CALL_STATE = new Set(['waiting', 'calling', 'in_call', 'scoring', 'done', 'failed']);
const VERDICTS = new Set(['select', 'borderline', 'reject']);
const VERIFY = new Set(['verified', 'mismatch', 'check_unavailable', 'pending']);

function agentDraft(raw: Obj): HikuAgentDraftCard | null {
  if (!str(raw.role_id) || !str(raw.agent_name) || !str(raw.subtitle) || !(str(raw.status) && DRAFT_STATUS.has(raw.status))) return null;
  if (!finite(raw.question_count) || raw.question_count < 0 || !Number.isInteger(raw.question_count)) return null;
  if (!Array.isArray(raw.questions)) return null;
  const questions: HikuAgentDraftCard['questions'] = [];
  for (const q of raw.questions) {
    if (!isObj(q) || !str(q.text) || !optional(q.id, str)) return null;
    questions.push({ ...(str(q.id) ? { id: q.id } : {}), text: cleanLine(q.text) });
  }
  const topics = strings(raw.more_topics);
  if (!topics) return null;
  return {
    type: 'agent_draft',
    role_id: raw.role_id,
    agent_name: cleanLine(raw.agent_name),
    subtitle: cleanLine(raw.subtitle),
    status: raw.status as HikuAgentDraftCard['status'],
    question_count: raw.question_count,
    questions,
    more_topics: topics,
  };
}

function testCall(raw: Obj): HikuTestCallCard | null {
  if (!nonEmpty(raw.candidate_id) || !(str(raw.state) && CALL_STATE.has(raw.state)) || !str(raw.subtitle)) return null;
  if (!(raw.duration_s === null || (finite(raw.duration_s) && raw.duration_s >= 0))) return null;
  if (!(raw.verdict === null || (str(raw.verdict) && VERDICTS.has(raw.verdict)))) return null;
  if (!(raw.overall_score === null || finite(raw.overall_score))) return null;
  if (!Array.isArray(raw.metrics)) return null;
  const metrics: HikuTestCallCard['metrics'] = [];
  for (const m of raw.metrics) {
    if (!isObj(m) || !str(m.name) || !finite(m.level) || !finite(m.max) || m.max <= 0) return null;
    metrics.push({ name: cleanLine(m.name), level: m.level, max: m.max });
  }
  return {
    type: 'test_call',
    candidate_id: raw.candidate_id,
    state: raw.state as HikuTestCallCard['state'],
    duration_s: raw.duration_s as number | null,
    verdict: raw.verdict as HikuTestCallCard['verdict'],
    overall_score: raw.overall_score as number | null,
    subtitle: cleanLine(raw.subtitle),
    metrics,
  };
}

/** A report's blocks (card and print view alike), each checked in full; null when any is not what this page draws. */
function reportBlocks(raw: unknown): HikuReportBlock[] | null {
  if (!Array.isArray(raw)) return null;
  const out: HikuReportBlock[] = [];
  for (const b of raw) {
    if (!isObj(b) || !nonEmpty(b.heading) || !str(b.note) || !str(b.as_of) || !Array.isArray(b.rows)) return null;
    const rows: HikuReportBlock['rows'] = [];
    for (const r of b.rows) {
      if (!isObj(r) || !nonEmpty(r.label) || !(finite(r.value) || str(r.value))) return null;
      rows.push({ label: cleanLine(r.label), value: str(r.value) ? cleanLine(r.value) : r.value });
    }
    out.push({ heading: cleanLine(b.heading), note: cleanLine(b.note), as_of: cleanLine(b.as_of), rows });
  }
  return out;
}

function report(raw: Obj): HikuReportCard | null {
  if (!nonEmpty(raw.report_id) || !nonEmpty(raw.title) || !str(raw.scope)) return null;
  const blocks = reportBlocks(raw.blocks);
  const exports = strings(raw.exports);
  if (!blocks || !exports) return null;
  return {
    type: 'report',
    report_id: raw.report_id,
    title: cleanLine(raw.title),
    scope: cleanLine(raw.scope),
    scope_id: str(raw.scope_id) ? raw.scope_id : null,
    blocks,
    exports,
  };
}

/** The print export's `print` object, checked in full; null when this page cannot draw it. Never throws. */
export function parseReportPrint(raw: unknown): HikuReportPrint | null {
  try {
    if (!isObj(raw)) return null;
    // The kind is never shown: one this page does not know is no reason to refuse (each retry is another audited export).
    if (!nonEmpty(raw.report_id) || !optional(raw.kind, str) || !nonEmpty(raw.title) || !str(raw.scope)) return null;
    if (!str(raw.from) || !str(raw.to) || !str(raw.generated_at) || !str(raw.footer)) return null;
    const blocks = reportBlocks(raw.blocks);
    const lines = strings(raw.lines);
    if (!blocks || !lines) return null;
    return {
      report_id: raw.report_id,
      kind: str(raw.kind) ? raw.kind : '',
      title: cleanLine(raw.title),
      scope: cleanLine(raw.scope),
      scope_id: str(raw.scope_id) ? raw.scope_id : null,
      from: raw.from,
      to: raw.to,
      generated_at: raw.generated_at,
      lines,
      blocks,
      footer: cleanLine(raw.footer),
    };
  } catch {
    return null;
  }
}

/** The digest's codes, in the server's order (report-messages.ts `HIKU_DIGEST_CODES`). */
export const DIGEST_CODES: readonly HikuDigestCode[] = ['dialler_halted', 'ashby_operations_failed', 'appointments_overdue', 'hiku_actions_unresolved'];

function digest(raw: Obj): HikuDigestCard | null {
  if (!Array.isArray(raw.items) || raw.items.length === 0) return null;
  const items: HikuDigestCard['items'] = [];
  const seen = new Set<string>();
  for (const item of raw.items) {
    if (!isObj(item) || !(str(item.code) && (DIGEST_CODES as readonly string[]).includes(item.code)) || seen.has(item.code)) return null;
    seen.add(item.code);
    if (!finite(item.count) || !Number.isInteger(item.count) || item.count < 0) return null;
    items.push({ code: item.code as HikuDigestCode, count: item.count });
  }
  return { type: 'digest', items };
}

/** A card message's `card`, checked in full; null when this page cannot draw it. Never throws. */
export function parseCard(raw: unknown): ParsedCard | null {
  try {
    if (!isObj(raw)) return null;
    if (looksLikeConfirm(raw)) {
      const card = parseConfirmCard(raw);
      return card ? { kind: 'confirm', card } : null;
    }
    switch (raw.type) {
      case 'agent_draft': {
        const card = agentDraft(raw);
        return card ? { kind: 'agent_draft', card } : null;
      }
      case 'test_call': {
        const card = testCall(raw);
        return card ? { kind: 'test_call', card } : null;
      }
      case 'report': {
        const card = report(raw);
        return card ? { kind: 'report', card } : null;
      }
      case 'digest': {
        const card = digest(raw);
        return card ? { kind: 'digest', card } : null;
      }
      case 'email_draft': {
        const card = parseEmailDraftCard(raw);
        return card ? { kind: 'email_draft', card } : null;
      }
      case 'attachment':
        if (!nonEmpty(raw.attachment_id) || !nonEmpty(raw.filename) || !finite(raw.chars) || raw.chars < 0 || !Number.isInteger(raw.chars)) return null;
        if (typeof raw.truncated !== 'boolean') return null;
        return {
          kind: 'attachment',
          card: { type: 'attachment', attachment_id: raw.attachment_id, filename: cleanLine(raw.filename), chars: raw.chars, truncated: raw.truncated },
        };
      case 'unresolved':
        return nonEmpty(raw.pending_action_id) ? { kind: 'unresolved', card: { type: 'unresolved', pending_action_id: raw.pending_action_id } } : null;
      case 'verify':
        return str(raw.status) && VERIFY.has(raw.status) ? { kind: 'verify', card: { type: 'verify', status: raw.status as HikuVerifyCard['status'] } } : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}
