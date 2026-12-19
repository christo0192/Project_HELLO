/**
 * Ask Hiku: the verify pattern (design 2.8).
 *
 * After every successful `draft` tool (the engine, through `executeToolCall`) and after every live
 * execution (confirm.ts), the server, never the model, reads back what was written and stores a
 * `verification` on the tool call:
 *
 *     { status: 'verified' | 'mismatch' | 'check_unavailable' | 'pending', checks: [{ name, ok, detail }] }
 *
 * A tool's `verify` spec does the read-back THROUGH THE TOOL CONTEXT ONLY (the same authorised route
 * with the user's own token, design 3.5): it receives the validated args, the handler's raw answer
 * (null when reconciling a crash, R30) and the context, and answers one result per check:
 *   - `ok`          the read-back matches what was sent;
 *   - `different`   it does not (`field` names what differs, shown to the user);
 *   - `pending`     an eventual thing is still being worked out (`thing` names it; no polling);
 *   - `unavailable` the read-back did not answer.
 * Status, first that applies: any `different` -> mismatch; any `unavailable` (or the spec threw, timed
 * out or answered nothing) -> check_unavailable; any `pending` -> pending; else verified.
 *
 * The user-facing sentences are the design's fixed templates (messages.ts, HIKU_VERIFY_TEXT); the
 * names put into them come from tool code (constants), sanitised and capped, never from the model.
 */

import type { HikuToolContext } from './tools/registry.js';
import { HIKU_VERIFY_TEXT, fillTemplate } from './messages.js';
import { redactForHiku } from './redact.js';
import { cleanText, pgJsonbOctets } from './pg-limits.js';
import { normalizeModelText } from './text.js';

/** One line through the prose sanitiser (the same rule as registry labels). */
function sanitizeLabel(text: string): string {
  return normalizeModelText(text, NAME_MAX).replace(/\s*\n\s*/g, ' ').trim();
}

export const HIKU_VERIFY_STATUSES = ['verified', 'mismatch', 'check_unavailable', 'pending'] as const;
export type HikuVerifyStatus = (typeof HIKU_VERIFY_STATUSES)[number];

export type HikuVerifyOutcome = 'ok' | 'different' | 'pending' | 'unavailable';

export interface HikuVerifyCheckResult {
  /** Fixed check name from tool code ("title", "the mapping read-back"). */
  name: string;
  outcome: HikuVerifyOutcome;
  /** For `different`: the field the user is told about. Defaults to `name`. */
  field?: string;
  /** For `pending`: the thing still being worked out ("The question parts"). Defaults to `name`. */
  // In mode 'reconcile' (S4 review F4) a spec may answer `pending` ONLY when the change IS applied and
  // only something derived from it is still settling: reconcile records `pending` as executed.
  thing?: string;
  /** Short server-side detail for the record (redacted, capped); never shown as a sentence. */
  detail?: string;
  /**
   * S8 review S3: context that is not part of "did it apply" (a calling halt, Ashby health). A fixed
   * sentence from tool code, posted as the closing notice when the read-back is otherwise verified.
   */
  notice?: string;
  /** Flat facts the model sees with the verification (`halted`, `phone_enabled`), from tool code. */
  facts?: Record<string, string | number | boolean | null>;
}

export interface HikuVerifyInput<A = Record<string, unknown>> {
  args: A;
  /** The handler's raw answer; null when reconciling a confirmed action with no result (R30). */
  raw: unknown;
  ctx: HikuToolContext;
  /** The card the user confirmed (its stored preview), for a read-back that compares with what the card said. */
  preview?: Record<string, unknown>;
  /**
   * `after_execute`: right after a successful handler; `reconcile`: read-back only, for an action whose
   * outcome is not known (a crash or an indeterminate answer). In `reconcile` an answer of `pending`
   * means "applied, still settling" and is recorded as executed (S4 review F4): a spec must answer
   * `different` when the change is not applied.
   */
  mode: 'after_execute' | 'reconcile';
}

export interface HikuVerifySpec<A = Record<string, unknown>> {
  /** Fixed name of the read-back as a whole, used as {check} when it does not answer. */
  name: string;
  /** Read-backs this spec makes (design 2.8: one for drafts, at most three for go-live). */
  reads: 1 | 2 | 3;
  run: (input: HikuVerifyInput<A>) => Promise<HikuVerifyCheckResult[]>;
  /**
   * Optional fixed sentence for `mismatch` instead of the design's default, with a `{field}`
   * placeholder (R52: a create whose read-back differs says the draft exists). Never model text.
   */
  mismatchTemplate?: string;
  /** S10 review M3: optional fixed sentence when the read-back does not answer, with an optional `{check}`. */
  unavailableTemplate?: string;
}

export interface HikuVerificationCheck {
  name: string;
  ok: boolean;
  outcome: HikuVerifyOutcome;
  detail: string | null;
}

/** What is stored in `hiku_tool_calls.verification` (and in a pending action's `result`). */
export interface HikuVerification {
  status: HikuVerifyStatus;
  checks: HikuVerificationCheck[];
  /** The name put into the user sentence ({field}, {check} or {thing}); null when verified. */
  subject: string | null;
  /** The spec's own mismatch sentence, if it has one (not stored). */
  mismatchTemplate?: string;
  /** The spec's own read-back-unanswered sentence, if it has one (not stored). */
  unavailableTemplate?: string;
  /** The first check's context sentence (S8 review S3), for a verified read-back. */
  notice?: string | null;
  /** The checks' context facts for the model. */
  facts?: Record<string, string | number | boolean | null>;
}

const NAME_MAX = 60;
const DETAIL_MAX = 200;
const MAX_CHECKS = 10;
/** The 0196 CHECK is 16,384 octets; stay well below it. */
const VERIFICATION_MAX_OCTETS = 8_000;

/** A name for a sentence or the record: one line, no `@`, at most 60 characters. */
function cleanName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const text = sanitizeLabel(cleanText(value).replace(/@/g, ' ')).slice(0, NAME_MAX).trim();
  return text === '' ? fallback : text;
}

function cleanDetail(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const redacted = redactForHiku(cleanText(value));
  const text = typeof redacted === 'string' ? redacted : '';
  return text.replace(/\s+/g, ' ').trim().slice(0, DETAIL_MAX) || null;
}

export function isVerifySpec(value: unknown): value is HikuVerifySpec {
  if (!value || typeof value !== 'object') return false;
  const spec = value as Partial<HikuVerifySpec>;
  return typeof spec.name === 'string'
    && spec.name.trim() !== ''
    && spec.name.length <= NAME_MAX
    && !spec.name.includes('@')
    && (spec.reads === 1 || spec.reads === 2 || spec.reads === 3)
    && typeof spec.run === 'function'
    && (spec.mismatchTemplate === undefined
      || (typeof spec.mismatchTemplate === 'string' && !spec.mismatchTemplate.includes('@') && spec.mismatchTemplate.length <= 300))
    && (spec.unavailableTemplate === undefined
      || (typeof spec.unavailableTemplate === 'string' && !spec.unavailableTemplate.includes('@') && spec.unavailableTemplate.length <= 300));
}

/** The status from the check results (precedence in the header). */
export function verificationFrom(spec: Pick<HikuVerifySpec, 'name'>, results: readonly HikuVerifyCheckResult[] | null): HikuVerification {
  const specName = cleanName(spec.name, 'the read-back');
  if (!Array.isArray(results) || results.length === 0) {
    return { status: 'check_unavailable', checks: [{ name: specName, ok: false, outcome: 'unavailable', detail: 'no_answer' }], subject: specName };
  }
  const checks: HikuVerificationCheck[] = [];
  let different: HikuVerifyCheckResult | null = null;
  let unavailable: HikuVerifyCheckResult | null = null;
  let pending: HikuVerifyCheckResult | null = null;
  for (const r of results.slice(0, MAX_CHECKS)) {
    const outcome: HikuVerifyOutcome = r && ['ok', 'different', 'pending', 'unavailable'].includes(r.outcome) ? r.outcome : 'unavailable';
    const name = cleanName(r?.name, specName);
    checks.push({ name, ok: outcome === 'ok', outcome, detail: cleanDetail(r?.detail) });
    if (outcome === 'different' && !different) different = r;
    if (outcome === 'unavailable' && !unavailable) unavailable = r ?? { name: specName, outcome };
    if (outcome === 'pending' && !pending) pending = r;
  }
  const notice = results.slice(0, MAX_CHECKS).map((r) => r?.notice).find((n): n is string => typeof n === 'string' && n.trim() !== '' && n.length <= 300 && !/[@{}\n\r]/.test(n)) ?? null;
  const facts: Record<string, string | number | boolean | null> = {};
  for (const r of results.slice(0, MAX_CHECKS)) {
    for (const [k, v] of Object.entries(r?.facts ?? {}).slice(0, 8)) {
      if (!/^[a-z][a-z0-9_]{0,40}$/.test(k)) continue;
      if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && /^[a-z0-9_]{1,40}$/.test(v))) facts[k] = v;
    }
  }
  const context = { ...(notice ? { notice } : {}), ...(Object.keys(facts).length > 0 ? { facts } : {}) };
  if (different) return { status: 'mismatch', checks, subject: cleanName(different.field ?? different.name, cleanName(different.name, specName)), ...context };
  if (unavailable) return { status: 'check_unavailable', checks, subject: cleanName(unavailable.name, specName), ...context };
  if (pending) return { status: 'pending', checks, subject: cleanName(pending.thing ?? pending.name, specName), ...context };
  return { status: 'verified', checks, subject: null, ...context };
}

const TIMED_OUT = Symbol('verify_timed_out');

/**
 * Run a verify spec: never throws. A spec that throws, times out or answers nothing is
 * `check_unavailable` named after the spec.
 */
export async function runVerify<A>(spec: HikuVerifySpec<A>, input: HikuVerifyInput<A>, timeoutMs: number): Promise<HikuVerification> {
  const v = await runVerifyInner(spec, input, timeoutMs);
  return {
    ...v,
    ...(typeof spec.mismatchTemplate === 'string' ? { mismatchTemplate: spec.mismatchTemplate } : {}),
    ...(typeof spec.unavailableTemplate === 'string' ? { unavailableTemplate: spec.unavailableTemplate } : {}),
  };
}

async function runVerifyInner<A>(spec: HikuVerifySpec<A>, input: HikuVerifyInput<A>, timeoutMs: number): Promise<HikuVerification> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      spec.run(input),
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, timeoutMs));
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    if (answer === TIMED_OUT) return verificationFrom(spec, null);
    return verificationFrom(spec, answer as HikuVerifyCheckResult[]);
  } catch {
    return verificationFrom(spec, null);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The stored form: JSON-safe and well inside the 0196 CHECK. */
export function storedVerification(v: HikuVerification): Record<string, unknown> {
  const full = { status: v.status, subject: v.subject, checks: v.checks.map((c) => ({ name: c.name, ok: c.ok, outcome: c.outcome, detail: c.detail })) };
  if (pgJsonbOctets(full) <= VERIFICATION_MAX_OCTETS) return full;
  return { status: v.status, subject: v.subject, checks: [], truncated: true };
}

/** What the model sees about a verification (status and check names only). */
export function modelVerification(v: HikuVerification): Record<string, unknown> {
  return { status: v.status, checks: v.checks.map((c) => ({ name: c.name, ok: c.ok })), ...(v.facts ? { facts: v.facts } : {}) };
}

/** The fixed user sentence for a verification (design 2.8), or null when verified (a check mark). */
export function verificationSentence(v: HikuVerification): string | null {
  switch (v.status) {
    case 'mismatch':
      return fillTemplate(v.mismatchTemplate ?? HIKU_VERIFY_TEXT.mismatch, { field: v.subject ?? 'one field' });
    case 'check_unavailable':
      return fillTemplate(v.unavailableTemplate ?? HIKU_VERIFY_TEXT.checkUnavailable, { check: v.subject ?? 'the read-back' });
    case 'pending':
      return fillTemplate(HIKU_VERIFY_TEXT.pending, { thing: v.subject ?? 'Part of it' });
    default:
      // S8 review S3: verified, with a context sentence ("It's live. Calling is halted right now…").
      return v.notice ?? null;
  }
}
