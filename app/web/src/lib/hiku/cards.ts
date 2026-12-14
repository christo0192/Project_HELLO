/**
 * Ask Hiku (M047): every card is checked in full before it is drawn (review round 2, finding 9). A card
 * whose fields are not exactly what this page draws (a wrong type, an array of the wrong things, an
 * unknown state word, a number that is not finite) is `null`, and the page shows a neutral notice
 * instead. Nothing here throws. Every string the card shows is cleaned (text.ts).
 *
 * The confirmation card is the API's pending card (`{id, tool, label, preview, preview_hash, expires_at,
 * state}`, types.ts); the engine's earlier shape (`type: 'confirm'`, `pending_action_id`) is read too.
 */
import { cleanLine } from './text';
import type {
  HikuActionState,
  HikuAgentDraftCard,
  HikuDigestCard,
  HikuFact,
  HikuReportCard,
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

const ACTION_STATES: ReadonlySet<string> = new Set(['pending', 'confirmed', 'declined', 'expired', 'executed', 'failed', 'superseded', 'unknown']);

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
}

export type ParsedCard =
  | { kind: 'confirm'; card: ConfirmCardData }
  | { kind: 'agent_draft'; card: HikuAgentDraftCard }
  | { kind: 'test_call'; card: HikuTestCallCard }
  | { kind: 'report'; card: HikuReportCard }
  | { kind: 'digest'; card: HikuDigestCard }
  | { kind: 'verify'; card: HikuVerifyCard }
  | { kind: 'unresolved'; card: HikuUnresolvedCard }
  | { kind: 'attachment'; card: HikuAttachmentCard };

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

function figures(raw: Obj): Pick<HikuReportCard, 'metrics' | 'proportions'> | null {
  if (!Array.isArray(raw.metrics)) return null;
  const metrics: HikuReportCard['metrics'] = [];
  for (const m of raw.metrics) {
    if (!isObj(m) || !str(m.key) || !str(m.label) || !str(m.value) || !optional(m.context, str)) return null;
    metrics.push({ key: m.key, label: cleanLine(m.label), value: cleanLine(m.value), context: str(m.context) ? cleanLine(m.context) : null });
  }
  let proportions: HikuReportCard['proportions'];
  if (raw.proportions !== undefined && raw.proportions !== null) {
    if (!Array.isArray(raw.proportions)) return null;
    proportions = [];
    for (const p of raw.proportions) {
      if (!isObj(p) || !str(p.key) || !str(p.label) || !finite(p.value) || !finite(p.total) || p.value < 0 || p.total < 0) return null;
      proportions.push({ key: p.key, label: cleanLine(p.label), value: p.value, total: p.total });
    }
  }
  return { metrics, proportions };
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

function report(raw: Obj): HikuReportCard | null {
  if (!nonEmpty(raw.report_id) || !str(raw.title) || !str(raw.range_label) || !dateText(raw.data_as_of)) return null;
  const f = figures(raw);
  if (!f) return null;
  return { type: 'report', report_id: raw.report_id, title: cleanLine(raw.title), range_label: cleanLine(raw.range_label), data_as_of: raw.data_as_of, ...f };
}

function digest(raw: Obj): HikuDigestCard | null {
  if (!str(raw.date_label)) return null;
  const f = figures(raw);
  if (!f) return null;
  return { type: 'digest', date_label: cleanLine(raw.date_label), ...f };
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
