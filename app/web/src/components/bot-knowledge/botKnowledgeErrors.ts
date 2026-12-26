/**
 * Bot knowledge (M057): a failed call as one plain sentence. Only the HTTP status and the stable `error`
 * code decide the line; refusal details (block reasons, pool sizes) are read field by field and checked,
 * never printed as the API sent them.
 */
import type { KnowledgeBlock, KnowledgeBlockReason, KnowledgeBot, KnowledgeHeading } from '../../lib/bot-knowledge-types';
import { BOT_LABELS, COPY, blockMessage, figure } from './botKnowledgeCopy';

export type KnowledgeAction = 'load' | 'save' | 'live' | 'archive' | 'restore' | 'settings' | 'dismiss' | 'words' | 'try' | 'check';

const REASONS: readonly KnowledgeBlockReason[] = [
  'money',
  'money_shorthand',
  'promise',
  'results',
  'contact',
  'link',
  'person_name',
  'to_the_bot',
  'source',
  'wrong_heading',
];

interface ErrorLike {
  status?: unknown;
  code?: unknown;
  body?: unknown;
}

function asError(error: unknown): ErrorLike {
  return error && typeof error === 'object' ? (error as ErrorLike) : {};
}

export function errorStatus(error: unknown): number | null {
  const s = asError(error).status;
  return typeof s === 'number' ? s : null;
}

/** The API's `error` code: `ApiError.code`, or the body's `error` string. */
export function errorCode(error: unknown): string | null {
  const e = asError(error);
  if (typeof e.code === 'string') return e.code;
  const body = e.body;
  if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error;
  }
  return null;
}

export function bodyOf(error: unknown): Record<string, unknown> {
  const body = asError(error).body;
  return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
}

/** The block reasons of a 422 `blocked_text`, as known codes only (unknown codes are dropped). */
export function blockedReasons(error: unknown): KnowledgeBlock[] {
  if (errorCode(error) !== 'blocked_text') return [];
  const raw = bodyOf(error).reasons;
  if (!Array.isArray(raw)) return [];
  const out: KnowledgeBlock[] = [];
  for (const r of raw) {
    // The SQL backstop sends bare codes; the API check sends objects.
    const reason = typeof r === 'string' ? r : r && typeof r === 'object' ? (r as { reason?: unknown }).reason : null;
    const field = r && typeof r === 'object' ? (r as { field?: unknown }).field : null;
    const about = r && typeof r === 'object' ? (r as { about?: unknown }).about : null;
    if (typeof reason !== 'string' || !REASONS.includes(reason as KnowledgeBlockReason)) continue;
    out.push({
      reason: reason as KnowledgeBlockReason,
      field: field === 'question' ? 'question' : 'body',
      message: '',
      ...(about === 'candidate_name' ? { about: 'candidate_name' as const } : {}),
    });
  }
  return out;
}

/** Turns blocks into lines in the page's own words (one per reason). */
export function blockLines(blocks: readonly KnowledgeBlock[], heading: KnowledgeHeading): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const b of blocks) {
    if (!REASONS.includes(b.reason)) continue;
    // The database's own name check: the candidate who asked is named, not someone on the team.
    const line = b.reason === 'person_name' && b.about === 'candidate_name' ? COPY.candidateName : blockMessage(b.reason, heading);
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
}

export function isVersionConflict(error: unknown): boolean {
  return errorStatus(error) === 409 && errorCode(error) === 'version_conflict';
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** The refusal when the whole store is full (500 items that are not archived). */
export function tooManyItemsLine(error: unknown): string {
  const max = num(bodyOf(error).max_items, 500);
  return `There are already ${figure(max)} knowledge items, the most allowed. Archive some that are no longer needed, then try again.`;
}

/**
 * "Too much knowledge for Christy, Inside Sales Associate: 41 of 40 items, 8,100 of 8,000 characters.
 * Archive or shorten something for this bot and job first."
 */
export function overLimitLine(error: unknown, jobName: (id: string | null) => string): string {
  const body = bodyOf(error);
  if (body.reason === 'too_many_items') return tooManyItemsLine(error);
  const bot = body.bot === 'christy' || body.bot === 'lexy' ? BOT_LABELS[body.bot as KnowledgeBot] : 'this bot';
  const job = typeof body.job_mapping_id === 'string' ? jobName(body.job_mapping_id) : 'all jobs';
  const items = num(body.items, 0);
  const chars = num(body.chars, 0);
  const maxItems = num(body.max_items, 40);
  const maxChars = num(body.max_chars, 8000);
  return `Too much knowledge for ${bot}, ${job}: ${figure(items)} of ${figure(maxItems)} items, ${figure(chars)} of ${figure(maxChars)} characters. Archive or shorten something for this bot and job first.`;
}

export function knowledgeErrorLine(error: unknown, action: KnowledgeAction): string {
  const status = errorStatus(error);
  const code = errorCode(error);
  if (status === 429) return action === 'try' ? COPY.tryTooMany : 'Too many changes in a short time. Wait a minute and try again.';
  if (code === 'forbidden_scope') return COPY.forbiddenScope;
  if (code === 'over_limit') {
    return bodyOf(error).reason === 'too_many_items'
      ? tooManyItemsLine(error)
      : 'Too much knowledge for this bot and job. Archive or shorten something for this bot and job first.';
  }
  if (status === 401 || status === 403) {
    return action === 'settings' ? 'Only an admin can change these settings.' : 'Your role cannot do this.';
  }
  if (code === 'version_conflict' || status === 409) {
    if (code === 'invalid_state') return 'This item is archived. Restore it first, then change it.';
    if (action === 'settings') return COPY.settingsConflict;
    // A card or History row was not being edited: the list reloads itself and says so.
    return action === 'save' ? COPY.conflict : COPY.changedReloaded;
  }
  if (status === 404) {
    const what = bodyOf(error).what;
    if (what === 'job') return 'That job is no longer in HIKU. Pick another job.';
    if (what === 'question') return COPY.questionGone;
    if (what === 'revision') return 'That earlier text is no longer there. Reload the page.';
    return 'This is no longer there. Reload the page.';
  }
  if (code === 'not_armed') return COPY.notArmed;
  if (code === 'knowledge_unavailable' || status === 503) {
    return 'Bot knowledge is not available just now. Try again in a minute.';
  }
  if (status === 400) {
    if (action === 'settings' && asError(error) && bodyOf(error).field === 'website') return COPY.settingsWebsiteError;
    return 'HIKU could not read this request. Reload the page and try again.';
  }
  if (status === 422 && code === 'blocked_text') return 'This text cannot be saved yet. Fix the points shown and try again.';
  switch (action) {
    case 'load':
      return COPY.loadFailed;
    case 'try':
      return COPY.tryFailed;
    case 'words':
      return COPY.wordsFailed;
    default:
      return "That didn't go through. Try again in a moment.";
  }
}
