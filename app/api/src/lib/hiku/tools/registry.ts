/**
 * Ask Hiku: the closed tool registry (design 2.1) — the type and the mechanics only. No real tool is
 * registered in this slice; tests register fake read, draft and live tools.
 *
 * Every call, in this order, before any handler runs:
 *   1. per-step / per-turn limits (`HikuTurnToolLimits`)       -> step_tool_limit | turn_tool_limit | live_limit
 *   2. unknown name (the registry is a closed map)             -> unknown_tool
 *   3. the user's role may not use the tool (`roleMayUse`)     -> role_not_allowed
 *   4. the tool's capability switch is off                     -> switched_off
 *   5. the strict zod input schema refuses the args, or the args hold a NUL / lone surrogate or are
 *      too large for Postgres (review F3)                      -> invalid_args
 * A refused call is still recorded (one `hiku_tool_calls` row, state `refused`, label "Refused").
 *
 * Then, right before the handler or preview, the engine's stop check runs (lease, cancel, wall
 * clock; review MUST 2 / 3). A `read` or `draft` tool runs its handler and the shaper reduces the raw
 * answer to the allow-listed, model-visible fields; a `live` tool NEVER runs its handler here: its
 * `preview` (server-side, side-effect free) is computed and the call is returned as a live proposal
 * for the engine to turn into a pending action (design section 4). Handlers and previews are bounded
 * by a timeout (review F5): a read that times out has failed; a draft or live call that times out has
 * an unknown outcome. Every call is recorded with its args and result summary redacted
 * (`redactForHiku`, review MUST 5) and the sha256 of its canonical args; idempotent by
 * (turn, step, idx).
 *
 * Labels never carry model text (review F6): the status line and the action log use the tool's
 * static `label`, or `labelFor(args)` built from VALIDATED args, sanitised and capped at 80
 * characters; a confirmation card uses the live tool's fixed `confirmLabel`.
 */

import { z } from 'zod';
import type { HikuCapability } from '../config.js';
import { canonicalCopy, canonicalHash, canonicalJson, sha256Hex } from '../canonical.js';
import { TOOL_NAME_RE } from '../envelope.js';
import { cleanDeep, hasBadText, PG_CAPS, pgJsonbOctets } from '../pg-limits.js';
import { redactForHiku } from '../redact.js';
import { normalizeModelText } from '../text.js';
import type { HikuGroundingView } from '../guards/grounding.js';
import { HIKU_CLAIM_KINDS, type HikuClaimKind } from '../guards/claims.js';
import { isVerifySpec, runVerify, storedVerification, type HikuVerification, type HikuVerifySpec } from '../verify.js';
import { HikuStoreError } from '../store.js';
import { hasFullAccess } from '../../rbac.js';

export type HikuToolClass = 'read' | 'draft' | 'live';
export type HikuStaffRole = 'admin' | 'interviewer' | 'viewer';

export const HIKU_TOOL_REFUSALS = [
  'unknown_tool',
  'role_not_allowed',
  'switched_off',
  'invalid_args',
  'step_tool_limit',
  'turn_tool_limit',
  'live_limit',
  'after_live_proposal',
  'turn_stopped',
  'pending_card_exists',
  // M047 slice M: the user's own agent in this chat does not look at that area (not a switch).
  'not_in_agent',
] as const;
export type HikuToolRefusal = (typeof HIKU_TOOL_REFUSALS)[number];

/** Capabilities whose tools touch candidates, Ashby or dialling: only `live` tools may use them (F10). */
export const HIKU_LIVE_CAPABILITIES: readonly HikuCapability[] = [
  'test_calls', 'ashby_go_live', 'lexy_go_live', 'dialler_control', 'dialler_resume', 'live_edits', 'ashby_write', 'buckets',
];

/** Capabilities only `read` tools may use (and every read tool uses one of them). */
export const HIKU_READ_CAPABILITIES: readonly HikuCapability[] = ['reads', 'reports', 'db_query', 'ashby_read', 'memory', 'user_agents', 'reviews', 'documents'];

/** The label stored and shown for a refused call (never model text). */
export const REFUSED_LABEL = 'Refused';
export const LABEL_MAX_CHARS = 80;

export interface HikuToolContext {
  userId: string;
  role: HikuStaffRole;
  conversationId: string;
  turnId: string;
  step: number;
  idx: number;
  /** The `hiku_tool_calls` row id (also the correlation id of any route call). */
  callId: string;
  /** The turn's cancel signal. A request already sent to a route is NOT cancelled by it (design 3.8). */
  signal: AbortSignal;
  /**
   * Aborted when this call's own timeout passes (confirm-time execution, S4 review M1b); the route
   * client aborts its request on it. Not the turn's cancel: a request already sent is never cancelled
   * by the cancel button (design 3.8).
   */
  deadline?: AbortSignal;
  /** The numbers this step may state (design 6.3); calc.compute refuses any operand it does not allow. */
  grounding?: HikuGroundingView;
  /**
   * Post a fixed server sentence as a notice through the turn's own guarded append (R29): throws
   * when the lease is lost, so nothing lands after it. Absent outside an engine turn.
   */
  notice?: (text: string) => Promise<void>;
  /** The turn's lease check (R29): throws when the lease is lost. Absent outside an engine turn. */
  guard?: () => void;
  /**
   * Slice 1 review: how long (ms) a loopback request may still wait for the per-user limiter, from the
   * call's own time and the turn's wall clock. Absent outside an engine turn (no wait: `rate_limited`).
   */
  limiterWaitMs?: () => number;
}

/** What a handler answers. `raw` is shaped before anything reaches the model. */
export type HikuHandlerResult =
  | { status: 'ok'; raw: unknown; httpStatus?: number }
  | {
      status: 'failed';
      code: string;
      httpStatus?: number;
      raw?: unknown;
      /** A few flat, server-built facts for the model (an id, a code); sanitised by `sanitizeDetail`. */
      detail?: Record<string, string | number | boolean | null>;
    }
  /**
   * R53: a write whose outcome is unclear (the request may have done its work): recorded as
   * `unknown_outcome`; never `failed`. Only draft and live handlers may answer it.
   */
  | { status: 'unknown'; code: string; httpStatus?: number }
  | { status: 'rate_limited'; retryAfterS?: number; /** 429 when the route itself answered (the request was sent). */ httpStatus?: number };

/** The model-visible result of a tool: allow-listed fields only (design 2.1). */
export interface HikuShapedResult {
  data: Record<string, unknown>;
  /** Text written by others (a JD, agent instructions): rendered in random-boundary untrusted blocks. */
  untrusted?: Array<{ source: string; text: string }>;
  /** Stored as `result_summary` (defaults to `data`), redacted. */
  summary?: Record<string, unknown>;
}

/**
 * A preview that refuses (S8): a stable code, the fixed sentence the user is told (posted as a notice
 * when the card is proposed, and as the closing notice when the refusal happens at confirm time, S8
 * review S6), and `done` when what was asked for is already the case ("already live": not a failure
 * of intent).
 */
export interface HikuPreviewRefusal {
  status: 'failed';
  code: string;
  notice?: string;
  done?: boolean;
}

export interface HikuLivePreview {
  /** What the confirmation card shows; hashed into `preview_hash`. */
  preview: Record<string, unknown>;
  /** The material facts re-checked at confirm time (keys must equal the tool's `materialFields`). */
  material: Record<string, unknown>;
}

interface HikuToolBase<A> {
  name: string;
  class: HikuToolClass;
  roles: readonly HikuStaffRole[];
  capability: HikuCapability;
  /** One line for the system prompt's catalogue (identical for every user, R20). */
  description: string;
  /** Strict zod object (`.strict()`): unknown keys refused. */
  input: z.ZodType<A>;
  /** Fixed status / action-log label ("Reading the agents"). */
  label: string;
  /** Optional label from VALIDATED args; sanitised and capped at 80 characters. */
  labelFor?: (args: A) => string;
  handler: (args: A, ctx: HikuToolContext) => Promise<HikuHandlerResult>;
  shaper: (raw: unknown, args: A) => HikuShapedResult;
  /** The read-back after a successful write (design 2.8): required for draft and live tools, optional for reads. */
  verify?: HikuVerifySpec<A>;
  /**
   * M047 reads (review NIT): what is stored of the args instead of the args themselves (values hashed). The
   * result is then digested and redacted like any args. A throw stores `{ unstorable: true }`.
   */
  storedArgsOf?: (args: unknown) => Record<string, unknown>;
  /**
   * The most octets a call's arguments may hold (default PG_CAPS.argsOctets, 200,000). Only for a tool whose arguments
   * are NOT stored as sent (it must also set `storedArgsOf`): a document's page is far larger than a stored argument may be.
   */
  maxArgsOctets?: number;
}

export interface HikuReadOrDraftTool<A = Record<string, unknown>> extends HikuToolBase<A> {
  class: 'read' | 'draft';
}

export interface HikuLiveTool<A = Record<string, unknown>> extends HikuToolBase<A> {
  class: 'live';
  /**
   * Server-side, side-effect free preview from current state (design 4 step 1). Every material field
   * must also be a top-level key of `preview` with the same value: at confirm time the material facts
   * are compared against the STORED preview (R36; there is no material column).
   */
  preview: (args: A, ctx: HikuToolContext) => Promise<HikuLivePreview | HikuPreviewRefusal>;
  materialFields: readonly string[];
  /** The card's fixed action label ("Go live"); never a function of args (F6). */
  confirmLabel: string;
  /**
   * What the claims guard ties to this tool (S4 review S1 / S2): a reply may claim these only after a
   * VERIFIED execution of this tool, and while a card of this tool is unresolved the guard also
   * catches pronoun-subject and subjectless forms of them.
   */
  claimKinds: readonly HikuClaimKind[];
  /**
   * S10: the kinds watched (stateful patterns, the data rule) while this tool's card is not a verified
   * execution, when wider than what a verified execution unlocks (a job pause card also watches the
   * ambiguous "Paused."). Must include every claim kind. Defaults to `claimKinds`.
   */
  watchKinds?: readonly HikuClaimKind[];
  /**
   * S10, R67: false when an unresolved attempt of this tool never blocks a new one. Only the tools
   * that stop calls (HIKU_STOP_CALL_TOOLS) may set it: stopping is idempotent and the safe direction,
   * so it may always be repeated. Defaults to blocking (R45).
   */
  unresolvedBlocks?: false;
  /**
   * S10 review (R63): sentences of the tool's own for the ways a click can end without a verified
   * execution, used instead of the generic ones (fixed, one line, at most 300 characters): an unknown
   * outcome, a definite failure or a confirm-time refusal, a card clicked after it expired, and a
   * refusal before any card (role, switch, invalid arguments).
   */
  unknownNotice?: string;
  /**
   * Run-6 A1: a fixed model-only note for a STOP tool (halt, pause), added to the confirmation turn's
   * result when the outcome is unknown, failed, or read back different / unreadable: doing it again is
   * the safe move. Never shown to the user.
   */
  stopAgainNote?: string;
  failedNotice?: string;
  /**
   * A fixed sentence for a definite failure with a particular code (a route's own reason), used instead of
   * `failedNotice` for that code. Each is a fixed sentence (one line, at most 300 characters, no at sign).
   */
  failedNotices?: Readonly<Record<string, string>>;
  /**
   * After a successful call: a short snake_case code of what really happened (counts), kept as the change-log
   * row's outcome code when the read-back is not different. Never model text; null for none.
   */
  outcomeCode?: (raw: unknown, args: Record<string, unknown>) => string | null;
  /**
   * A confirmed action whose outcome stays unknown is read back (reconcile) this many times, then CLOSED as
   * unclear with `giveUpNotice` (a fixed sentence) and no longer blocks a new action of the chat. Absent: it
   * stays open (the default for every other live tool).
   */
  reconcileGiveUpAfter?: number;
  giveUpNotice?: string;
  expiredNotice?: string;
  refusedNotice?: string;
  /** S10 review S1: this tool's own card life in seconds (shorter than the default only). */
  pendingTtlSeconds?: number;
  /**
   * S10 review S5: the confirm-time decision audit may fail open (logged) for this tool, because the
   * wrapped route audits the action in its own transaction. `dialler.pause_all` only.
   */
  auditFailOpen?: true;
  /** Where a person checks the outcome ("Live Jobs"), for the unresolved notice (S4 review S4). */
  checkWhere?: string;
  /**
   * The fixed sentence when the preview itself times out or throws (S8 review S7): a definite "nothing
   * was sent", never "something may have been saved".
   */
  previewFailedNotice?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HikuToolDefinition = HikuReadOrDraftTool<any> | HikuLiveTool<any>;

export interface HikuToolAccess {
  role: HikuStaffRole;
  /** A capability missing here is off (fail closed). */
  capabilities: Readonly<Partial<Record<HikuCapability, boolean>>>;
  /**
   * M047 slice M: a narrowing only (a "My Hiku agent" answering in this chat). A tool it answers false for
   * is refused as switched off; it is asked only AFTER the role and the switch allowed the tool.
   */
  allowTool?: (name: string) => boolean;
}

export type HikuToolCheck =
  | { ok: true; def: HikuToolDefinition; args: Record<string, unknown> }
  | { ok: false; code: HikuToolRefusal; def: HikuToolDefinition | null };

function isStrictObject(schema: unknown): boolean {
  if (!(schema instanceof z.ZodObject)) return false;
  const catchall = (schema.def as { catchall?: unknown }).catchall;
  return catchall instanceof z.ZodNever;
}

function fixedLabel(text: unknown): boolean {
  return typeof text === 'string' && text.trim() !== '' && text.length <= LABEL_MAX_CHARS && !text.includes('@') && !hasBadText(text);
}

/** The one tool that may fail its decision audit open (R63). */
export const HIKU_FAIL_OPEN_TOOL = 'dialler.pause_all';

/**
 * R67: the tools that stop calls. Only these may skip the unresolved block (`unresolvedBlocks: false`):
 * a second halt or a second pause of the same mapping is harmless (0110 escalates a halt; the
 * mapping status RPC sets `paused` again on a paused row), so stopping may always be repeated.
 */
export const HIKU_STOP_CALL_TOOLS: readonly string[] = Object.freeze(['dialler.pause_all', 'ashby.pause_mapping']);

/** A fixed sentence from tool code: one line, no at sign, at most 300 characters. */
export function fixedSentence(text: unknown): text is string {
  return typeof text === 'string' && text.trim() !== '' && text.length <= 300 && !text.includes('@') && !/[\n\r{}]/.test(text) && !hasBadText(text);
}

/**
 * R45: does an unresolved attempt with `a` block a new one with `b` of the same tool? Yes, except
 * for the tools that stop calls (R67: stopping may always be repeated).
 */
export function sameAttemptScope(def: HikuToolDefinition | undefined, _a: Record<string, unknown>, _b: Record<string, unknown>): boolean {
  return !(def && def.class === 'live' && def.unresolvedBlocks === false);
}

/** A display label: model-free text through the prose sanitiser, one line, at most 80 characters. */
export function sanitizeLabel(text: string): string {
  return normalizeModelText(text, LABEL_MAX_CHARS).replace(/\s*\n\s*/g, ' ').trim();
}

/**
 * The one rule for who may use a tool (M056, owner 2026-12-22): the roles the tool lists and, for a tool an
 * admin has, an interviewer as well. By class, not by name, so a tool added later with `roles: ['admin']` is
 * covered. A viewer has what the tool lists, which is nothing today.
 */
function roleMayUse(def: Pick<HikuToolDefinition, 'roles'>, role: HikuStaffRole): boolean {
  return def.roles.includes(role) || (hasFullAccess(role) && def.roles.includes('admin'));
}

export class HikuToolRegistry {
  private readonly tools: ReadonlyMap<string, HikuToolDefinition>;

  constructor(definitions: readonly HikuToolDefinition[]) {
    const map = new Map<string, HikuToolDefinition>();
    for (const def of definitions) {
      if (!TOOL_NAME_RE.test(def.name) || def.name.includes('@')) throw new Error(`hiku_tool_name_invalid:${def.name}`);
      if (map.has(def.name)) throw new Error(`hiku_tool_duplicate:${def.name}`);
      if (!['read', 'draft', 'live'].includes(def.class)) throw new Error(`hiku_tool_class_invalid:${def.name}`);
      if (!Array.isArray(def.roles) || def.roles.length === 0) throw new Error(`hiku_tool_roles_missing:${def.name}`);
      if (!isStrictObject(def.input)) throw new Error(`hiku_tool_schema_not_strict:${def.name}`);
      if (typeof def.handler !== 'function' || typeof def.shaper !== 'function') throw new Error(`hiku_tool_incomplete:${def.name}`);
      if (!fixedLabel(def.label)) throw new Error(`hiku_tool_label_invalid:${def.name}`);
      if (def.labelFor !== undefined && typeof def.labelFor !== 'function') throw new Error(`hiku_tool_label_invalid:${def.name}`);
      if (typeof def.description !== 'string' || def.description.includes('@') || def.description.trim() === '') {
        throw new Error(`hiku_tool_description_invalid:${def.name}`);
      }
      if (def.class === 'live') {
        if (typeof def.preview !== 'function') throw new Error(`hiku_tool_live_without_preview:${def.name}`);
        if (!Array.isArray(def.materialFields) || def.materialFields.length === 0) {
          throw new Error(`hiku_tool_live_without_material:${def.name}`);
        }
        if (!fixedLabel(def.confirmLabel)) throw new Error(`hiku_tool_live_without_confirm_label:${def.name}`);
        if (!Array.isArray(def.claimKinds) || def.claimKinds.length === 0 || !def.claimKinds.every((k) => (HIKU_CLAIM_KINDS as readonly string[]).includes(k))) {
          throw new Error(`hiku_tool_live_without_claim_kinds:${def.name}`);
        }
        if (def.checkWhere !== undefined && !fixedLabel(def.checkWhere)) throw new Error(`hiku_tool_check_where_invalid:${def.name}`);
        if (def.previewFailedNotice !== undefined && !fixedSentence(def.previewFailedNotice)) throw new Error(`hiku_tool_preview_notice_invalid:${def.name}`);
        for (const [code, sentence] of Object.entries(def.failedNotices ?? {})) {
          if (!/^[a-z][a-z0-9_]{0,63}$/.test(code) || !fixedSentence(sentence)) throw new Error(`hiku_tool_notice_invalid:${def.name}:failedNotices`);
        }
        if (def.reconcileGiveUpAfter !== undefined && (!Number.isInteger(def.reconcileGiveUpAfter) || def.reconcileGiveUpAfter < 1 || def.reconcileGiveUpAfter > 20 || !fixedSentence(def.giveUpNotice))) {
          throw new Error(`hiku_tool_give_up_invalid:${def.name}`);
        }
        for (const key of ['unknownNotice', 'failedNotice', 'expiredNotice', 'refusedNotice'] as const) {
          if (def[key] !== undefined && !fixedSentence(def[key])) throw new Error(`hiku_tool_notice_invalid:${def.name}:${key}`);
        }
        if (def.pendingTtlSeconds !== undefined && (!Number.isInteger(def.pendingTtlSeconds) || def.pendingTtlSeconds < 60 || def.pendingTtlSeconds > 600)) {
          throw new Error(`hiku_tool_pending_ttl_invalid:${def.name}`);
        }
        // S10 review S7 / S5 (R63), R67: only the tools that stop calls may skip the unresolved block,
        // and only the halt of all calling may fail its decision audit open; anything else is a
        // registration error.
        if (def.unresolvedBlocks === false && !HIKU_STOP_CALL_TOOLS.includes(def.name)) throw new Error(`hiku_tool_unresolved_blocks_not_allowed:${def.name}`);
        if (def.auditFailOpen !== undefined && (def.auditFailOpen !== true || def.name !== HIKU_FAIL_OPEN_TOOL)) throw new Error(`hiku_tool_audit_fail_open_not_allowed:${def.name}`);
        if (def.watchKinds !== undefined && (!Array.isArray(def.watchKinds)
          || !def.watchKinds.every((k) => (HIKU_CLAIM_KINDS as readonly string[]).includes(k))
          || !def.claimKinds.every((k) => def.watchKinds!.includes(k)))) {
          throw new Error(`hiku_tool_watch_kinds_invalid:${def.name}`);
        }
      }
      if (def.class !== 'read' && !isVerifySpec(def.verify)) throw new Error(`hiku_tool_without_verify:${def.name}`);
      if (def.class === 'read' && def.verify !== undefined && !isVerifySpec(def.verify)) throw new Error(`hiku_tool_verify_invalid:${def.name}`);
      // M047 S7: a read tool is on `reads`, or on `reports` (the report tools store a row of Hiku's own).
      // M047 reads (R69): or on `db_query` / `ashby_read`, which only read-class tools may use.
      // M047 slice M: or on `memory` / `user_agents` (their tools only post a proposal card; the user saves it).
      if (def.class === 'read' && !HIKU_READ_CAPABILITIES.includes(def.capability)) throw new Error(`hiku_tool_read_capability:${def.name}`);
      if (def.class !== 'read' && HIKU_READ_CAPABILITIES.includes(def.capability)) throw new Error(`hiku_tool_write_on_reads_switch:${def.name}`);
      // Defence in depth (F10): a tool on a live switch is a live tool, so it can only ever be carded.
      if (HIKU_LIVE_CAPABILITIES.includes(def.capability) && def.class !== 'live') {
        throw new Error(`hiku_tool_live_capability_not_live:${def.name}`);
      }
      map.set(def.name, Object.freeze({ ...def }));
    }
    this.tools = map;
  }

  get size(): number {
    return this.tools.size;
  }

  get(name: string): HikuToolDefinition | undefined {
    return typeof name === 'string' ? this.tools.get(name) : undefined;
  }

  /** Every tool, sorted by name (the catalogue order, identical for every user). */
  list(): HikuToolDefinition[] {
    return [...this.tools.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** Names this user may call right now: role allowed AND switch on (for `<hiku_context>`). */
  enabledFor(access: HikuToolAccess): string[] {
    return this.list()
      .filter((def) => roleMayUse(def, access.role) && access.capabilities[def.capability] === true)
      .filter((def) => !access.allowTool || access.allowTool(def.name))
      .map((def) => def.name);
  }

  /** Steps 2 to 5 of the order above. Pure: no handler runs. */
  check(call: { tool: string; args: unknown }, access: HikuToolAccess): HikuToolCheck {
    const def = typeof call.tool === 'string' ? this.tools.get(call.tool) : undefined;
    if (!def) return { ok: false, code: 'unknown_tool', def: null };
    if (!roleMayUse(def, access.role)) return { ok: false, code: 'role_not_allowed', def };
    if (access.capabilities[def.capability] !== true) return { ok: false, code: 'switched_off', def };
    if (access.allowTool && !access.allowTool(def.name)) return { ok: false, code: 'not_in_agent', def };
    if (hasBadText(call.args) || pgJsonbOctets(call.args) > (def.storedArgsOf && def.maxArgsOctets ? def.maxArgsOctets : PG_CAPS.argsOctets)) return { ok: false, code: 'invalid_args', def };
    const parsed = def.input.safeParse(call.args);
    if (!parsed.success) return { ok: false, code: 'invalid_args', def };
    return { ok: true, def, args: parsed.data as Record<string, unknown> };
  }

  /** The label for a validated call (F6): `labelFor(args)` sanitised, else the static label. */
  labelOf(def: HikuToolDefinition, args: Record<string, unknown>): string {
    if (def.labelFor) {
      try {
        const built = sanitizeLabel(String(def.labelFor(args)));
        if (built !== '') return built;
      } catch {
        // fall back to the static label
      }
    }
    return sanitizeLabel(def.label) || def.name;
  }
}

/** Step 1: the per-step and per-turn limits (design 2.1 as amended by R17). */
export class HikuTurnToolLimits {
  private stepCalls = 0;
  private turnCalls = 0;
  private liveProposals = 0;

  constructor(private readonly limits: { toolCallsPerStep: number; toolCallsPerTurn: number; liveProposalsPerTurn: number }) {}

  startStep(): void {
    this.stepCalls = 0;
  }

  get callsThisTurn(): number {
    return this.turnCalls;
  }

  /** Counts the call (refused or not) and answers the limit it breaks, if any. */
  admit(cls: HikuToolClass | null): 'step_tool_limit' | 'turn_tool_limit' | 'live_limit' | null {
    this.stepCalls += 1;
    this.turnCalls += 1;
    if (cls === 'live') this.liveProposals += 1;
    if (this.stepCalls > this.limits.toolCallsPerStep) return 'step_tool_limit';
    if (this.turnCalls > this.limits.toolCallsPerTurn) return 'turn_tool_limit';
    if (cls === 'live' && this.liveProposals > this.limits.liveProposalsPerTurn) return 'live_limit';
    return null;
  }
}

// ── recording ──

export type HikuToolCallState = 'refused' | 'executing' | 'ok' | 'failed' | 'pending_confirmation' | 'unknown_outcome';

export interface HikuNewToolCall {
  id: string;
  turnId: string;
  conversationId: string;
  userId: string;
  step: number;
  idx: number;
  tool: string;
  class: HikuToolClass | null;
  args: Record<string, unknown>;
  argsHash: string;
  state: 'refused' | 'executing';
  refusalCode: string | null;
  label: string | null;
}

export interface HikuToolCallRow extends Omit<HikuNewToolCall, 'state'> {
  state: HikuToolCallState;
  httpStatus: number | null;
  resultSummary: Record<string, unknown> | null;
  /** The read-back after the call (design 2.8), or null. */
  verification?: Record<string, unknown> | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface HikuToolCallFinish {
  id: string;
  state: Exclude<HikuToolCallState, 'executing'>;
  refusalCode?: string | null;
  httpStatus?: number | null;
  resultSummary?: Record<string, unknown> | null;
  /** The read-back (design 2.8), written with the final state when given (confirm-time execution). */
  verification?: Record<string, unknown> | null;
}

/** The part of the store the registry records through. */
export interface HikuToolRecorder {
  /** Insert-once by (turn_id, step, idx): on a repeat, the stored row and inserted=false. */
  insertToolCall(row: HikuNewToolCall): Promise<{ inserted: boolean; row: HikuToolCallRow }>;
  /** Finishes a call that is still `executing`; false when it was not (swept, or already finished). */
  finishToolCall(finish: HikuToolCallFinish): Promise<boolean>;
  /** Stores the verification of a call that finished `ok` (design 2.8); false when it is not `ok`. */
  setToolCallVerification(id: string, verification: Record<string, unknown>): Promise<boolean>;
}

export type HikuToolOutcome =
  | { kind: 'refused'; callId: string; code: HikuToolRefusal; tool: string; label: string | null }
  | { kind: 'ok'; callId: string; tool: string; cls: HikuToolClass; label: string; result: HikuShapedResult; httpStatus: number | null; verification?: HikuVerification | null }
  | { kind: 'failed'; callId: string; tool: string; cls: HikuToolClass; label: string; code: string; httpStatus: number | null; detail?: Record<string, string | number | boolean | null> }
  | { kind: 'rate_limited'; callId: string; tool: string; label: string; retryAfterS: number | null }
  | {
      kind: 'live_proposal';
      callId: string;
      tool: string;
      label: string;
      confirmLabel: string;
      args: Record<string, unknown>;
      argsHash: string;
      preview: Record<string, unknown>;
      previewHash: string;
      material: Record<string, unknown>;
    }
  | { kind: 'unknown_outcome'; callId: string; tool: string; cls: HikuToolClass | null; label: string | null; code: string };

const DETAIL_KEY_RE = /^[a-z][a-z0-9_]{0,40}$/;
const DETAIL_VALUE_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9][a-z0-9_]{0,63})$/i;

/** A failed result's facts for the model: at most 8 flat entries, ids and codes only, else dropped. */
export function sanitizeDetail(detail: unknown): Record<string, string | number | boolean | null> | undefined {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(detail as Record<string, unknown>).slice(0, 8)) {
    if (!DETAIL_KEY_RE.test(k) || k === 'status' || k === 'code' || k === 'http_status') continue;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v as never;
    else if (typeof v === 'string' && DETAIL_VALUE_RE.test(v)) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Argument keys whose values are free text: stored as `{chars, sha256}`, never as text (R51). */
export const FREE_TEXT_ARG_KEYS: ReadonlySet<string> = new Set([
  'jd', 'interviewer_instructions', 'question', 'follow_up_hint', 'instruction', 'default_instruction', 'description', 'text',
  // R68: a candidate name searched for (candidates.search) is never stored as text.
  'name_contains',
  // M047 slice M: a proposed memory or agent is stored with the call as its length and hash only.
  'subject', 'instructions', 'starter', 'agent_name', 'label', 'hint',
]);
/** Any other string longer than this is stored as `{chars, sha256}` too. */
export const STORED_ARG_TEXT_MAX = 200;

/**
 * R51: long free text never reaches a pattern or the table. Every value under a free-text key (or
 * a rubric), and any string over STORED_ARG_TEXT_MAX characters, becomes `{chars, sha256}`; keys
 * over the same length are cut. Linear in the size of the args.
 */
export function digestFreeText(value: unknown, key = '', inRubric = false, depth = 0): unknown {
  if (depth > 64) return null;
  if (typeof value === 'string') {
    return FREE_TEXT_ARG_KEYS.has(key) || inRubric || value.length > STORED_ARG_TEXT_MAX ? { chars: value.length, sha256: sha256Hex(value) } : value;
  }
  if (Array.isArray(value)) return value.map((v) => digestFreeText(v, key, inRubric, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__') continue;
      out[k.length > STORED_ARG_TEXT_MAX ? k.slice(0, STORED_ARG_TEXT_MAX) : k] = digestFreeText(v, k, inRubric || k === 'rubric', depth + 1);
    }
    return out;
  }
  return value;
}

/** The args a tool asks to store in their place (`storedArgsOf`), else the args. */
function storedSource(def: HikuToolDefinition | null | undefined, rawArgs: unknown): unknown {
  if (!def?.storedArgsOf) return rawArgs;
  try {
    return def.storedArgsOf(rawArgs);
  } catch {
    return { unstorable: true };
  }
}

/** Args as stored: free text digested (R51), redacted (MUST 5), cleaned, canonical, size-capped the Postgres way (F3). */
export function storedArgs(args: unknown): Record<string, unknown> {
  const source = args && typeof args === 'object' && !Array.isArray(args) ? digestFreeText(args) as Record<string, unknown> : {};
  let copy: Record<string, unknown>;
  try {
    copy = canonicalCopy(cleanDeep(redactForHiku(source)) as Record<string, unknown>);
  } catch {
    copy = { unserialisable: true };
  }
  return pgJsonbOctets(copy) > PG_CAPS.argsOctets ? { truncated: true } : copy;
}

export function argsHashOf(args: unknown): string {
  try {
    return canonicalHash(args ?? {});
  } catch {
    return canonicalHash({ unserialisable: true });
  }
}

/** A result summary as stored: redacted, cleaned, size-capped the Postgres way. */
export function storedSummary(summary: Record<string, unknown>): Record<string, unknown> {
  try {
    const copy = JSON.parse(canonicalJson(cleanDeep(redactForHiku(summary)))) as Record<string, unknown>;
    if (!copy || typeof copy !== 'object' || Array.isArray(copy)) return { unserialisable: true };
    return pgJsonbOctets(copy) > PG_CAPS.summaryOctets ? { truncated: true } : copy;
  } catch {
    return { unserialisable: true };
  }
}

function outcomeFromStored(row: HikuToolCallRow): HikuToolOutcome {
  const label = row.label ?? row.tool;
  switch (row.state) {
    case 'refused':
      return { kind: 'refused', callId: row.id, code: (row.refusalCode ?? 'unknown_tool') as HikuToolRefusal, tool: row.tool, label: row.label };
    case 'ok':
      return { kind: 'ok', callId: row.id, tool: row.tool, cls: row.class ?? 'read', label, result: { data: row.resultSummary ?? {} }, httpStatus: row.httpStatus };
    case 'failed':
      return { kind: 'failed', callId: row.id, tool: row.tool, cls: row.class ?? 'read', label, code: 'failed', httpStatus: row.httpStatus };
    default:
      // executing (a crash mid-call), pending_confirmation or unknown_outcome: never run again.
      return { kind: 'unknown_outcome', callId: row.id, tool: row.tool, cls: row.class, label: row.label, code: 'replayed' };
  }
}

const TIMED_OUT = Symbol('timed_out');

/**
 * R45 / R65 for draft and live writes: once a write may have been done, a STORE failure while recording
 * it must not turn the outcome into an error (the engine would then say "Nothing was changed"). Only a
 * store error is absorbed (the call row is left for the sweeper to close as unknown); anything else,
 * a lost lease above all (R29), is thrown as before.
 */
async function recordAfterWrite(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (!(err instanceof HikuStoreError)) throw err;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
    (timer as { unref?: () => void }).unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export interface ExecuteToolCallInput {
  registry: HikuToolRegistry;
  limits: HikuTurnToolLimits;
  recorder: HikuToolRecorder;
  access: HikuToolAccess;
  call: { tool: string; args: unknown };
  ctx: Omit<HikuToolContext, 'callId'>;
  newId: () => string;
  /** A refusal forced by the engine (after a live proposal, or the turn is stopping). */
  forceRefusal?: HikuToolRefusal;
  /**
   * Runs immediately before the handler or preview (MUST 2 / 3). It throws to abandon the call with
   * no further write (a lost lease), or answers 'stop' to refuse it as `turn_stopped` (cancel, wall
   * clock).
   */
  beforeRun?: () => 'stop' | null;
  /** The handler / preview timeout (F5), already bounded by the turn's wall clock. */
  timeoutMs?: number;
  /** Called with the sanitised label right before the handler or preview runs (the status line). */
  onStart?: (label: string) => void;
  /**
   * R71: called once a draft has been saved and read back (the change log's second caller). Best effort: a
   * throw is swallowed here (the caller reports it as an operator event); the saved draft stays.
   */
  onDraftSaved?: (saved: { tool: string; callId: string; args: Record<string, unknown>; raw: unknown; verification: HikuVerification | null }) => Promise<void>;
}

/** Run one tool call through every check, record it, and return what happened. */
export async function executeToolCall(input: ExecuteToolCallInput): Promise<HikuToolOutcome> {
  const { registry, limits, recorder, access, call, ctx } = input;
  const toolName = typeof call.tool === 'string' && call.tool.length > 0 ? call.tool.slice(0, 100) : 'unknown';
  const known = registry.get(toolName);
  const limitRefusal = input.forceRefusal ?? limits.admit(known?.class ?? null);
  const checked: HikuToolCheck = limitRefusal ? { ok: false, code: limitRefusal, def: known ?? null } : registry.check(call, access);
  const rawArgs = checked.ok ? checked.args : (call.args as Record<string, unknown>);
  const def = checked.def;
  const label = checked.ok ? registry.labelOf(checked.def, checked.args) : def ? REFUSED_LABEL : null;

  const row: HikuNewToolCall = {
    id: input.newId(),
    turnId: ctx.turnId,
    conversationId: ctx.conversationId,
    userId: ctx.userId,
    step: ctx.step,
    idx: ctx.idx,
    tool: toolName,
    class: def ? def.class : null,
    args: storedArgs(storedSource(def, rawArgs)),
    argsHash: argsHashOf(rawArgs),
    state: checked.ok ? 'executing' : 'refused',
    refusalCode: checked.ok ? null : checked.code,
    label,
  };
  const recorded = await recorder.insertToolCall(row);
  if (!recorded.inserted) {
    const stored = outcomeFromStored(recorded.row);
    if (recorded.row.state === 'executing') await recorder.finishToolCall({ id: recorded.row.id, state: 'unknown_outcome' });
    return stored;
  }
  const callId = recorded.row.id;
  if (!checked.ok) {
    // S10 review M3: a live tool's own sentence for a refusal before any card (role, switch, arguments).
    if (def && def.class === 'live' && fixedSentence(def.refusedNotice) && ['role_not_allowed', 'switched_off', 'not_in_agent', 'invalid_args'].includes(checked.code)) {
      try {
        await ctx.notice?.(def.refusedNotice);
      } catch {
        // a lost lease: the turn's guard stops it
      }
    }
    return { kind: 'refused', callId, code: checked.code, tool: toolName, label };
  }

  const okDef = checked.def;
  const okLabel = label as string;
  // The stop check right before anything runs (MUST 2 / 3). A throw (lost lease) leaves the row
  // `executing` for the sweeper; 'stop' refuses the call.
  if (input.beforeRun?.() === 'stop') {
    await recorder.finishToolCall({ id: callId, state: 'refused', refusalCode: 'turn_stopped' });
    return { kind: 'refused', callId, code: 'turn_stopped', tool: okDef.name, label: REFUSED_LABEL };
  }
  input.onStart?.(okLabel);
  const toolCtx: HikuToolContext = { ...ctx, callId };
  const timeoutMs = input.timeoutMs ?? 20_000;
  const timedOutAsUnknown = async (): Promise<HikuToolOutcome> => {
    await recordAfterWrite(() => recorder.finishToolCall({ id: callId, state: 'unknown_outcome', resultSummary: { status: 'unknown_outcome', code: 'handler_timeout' } }));
    return { kind: 'unknown_outcome', callId, tool: okDef.name, cls: okDef.class, label: okLabel, code: 'handler_timeout' };
  };

  if (okDef.class === 'live') {
    let preview: HikuLivePreview | HikuPreviewRefusal | typeof TIMED_OUT;
    try {
      preview = await withTimeout(okDef.preview(checked.args, toolCtx), timeoutMs);
    } catch {
      preview = { status: 'failed', code: 'check_unavailable', notice: okDef.previewFailedNotice };
    }
    // S8 review S7: a preview only reads, so its timeout is a definite failure (nothing was sent).
    if (preview === TIMED_OUT) preview = { status: 'failed', code: 'preview_timeout', notice: okDef.previewFailedNotice };
    if ('status' in preview) {
      if (fixedSentence(preview.notice)) {
        try {
          await toolCtx.notice?.(preview.notice);
        } catch {
          // a lost lease: the finish below is refused by the turn's guarded recorder
        }
      }
      await recorder.finishToolCall({ id: callId, state: 'failed', resultSummary: { status: 'failed', code: preview.code } });
      return { kind: 'failed', callId, tool: okDef.name, cls: 'live', label: okLabel, code: preview.code, httpStatus: null };
    }
    let args: Record<string, unknown>;
    let previewCopy: Record<string, unknown>;
    try {
      args = canonicalCopy(checked.args);
      previewCopy = canonicalCopy(preview.preview);
      if (!previewCopy || typeof previewCopy !== 'object' || Array.isArray(previewCopy)) throw new Error('preview_shape');
      if (hasBadText(previewCopy) || pgJsonbOctets(previewCopy) > PG_CAPS.previewOctets) throw new Error('preview_unstorable');
    } catch {
      await recorder.finishToolCall({ id: callId, state: 'failed', resultSummary: { status: 'failed', code: 'preview_invalid' } });
      return { kind: 'failed', callId, tool: okDef.name, cls: 'live', label: okLabel, code: 'preview_invalid', httpStatus: null };
    }
    const material: Record<string, unknown> = {};
    for (const field of okDef.materialFields) material[field] = preview.material?.[field] ?? null;
    // R36: the material facts are re-checked at confirm time against the STORED preview, so each one
    // must be in the preview itself, equal to what the tool declared.
    const materialInPreview = okDef.materialFields.every(
      (field) => Object.prototype.hasOwnProperty.call(previewCopy, field) && canonicalJson(previewCopy[field]) === canonicalJson(material[field]),
    );
    if (!materialInPreview) {
      await recorder.finishToolCall({ id: callId, state: 'failed', resultSummary: { status: 'failed', code: 'preview_invalid' } });
      return { kind: 'failed', callId, tool: okDef.name, cls: 'live', label: okLabel, code: 'preview_invalid', httpStatus: null };
    }
    return {
      kind: 'live_proposal',
      callId,
      tool: okDef.name,
      label: okLabel,
      confirmLabel: okDef.confirmLabel,
      args,
      argsHash: canonicalHash(args),
      preview: previewCopy,
      previewHash: canonicalHash(previewCopy),
      material,
    };
  }

  let result: HikuHandlerResult | typeof TIMED_OUT;
  try {
    result = await withTimeout(okDef.handler(checked.args, toolCtx), timeoutMs);
  } catch {
    result = { status: 'failed', code: 'handler_error' };
  }
  if (result === TIMED_OUT) {
    if (okDef.class !== 'read') return timedOutAsUnknown();
    await recorder.finishToolCall({ id: callId, state: 'failed', resultSummary: { status: 'failed', code: 'handler_timeout' } });
    return { kind: 'failed', callId, tool: okDef.name, cls: okDef.class, label: okLabel, code: 'handler_timeout', httpStatus: null };
  }
  if (result.status === 'rate_limited') {
    const retryAfterS = Number.isFinite(result.retryAfterS) ? Math.max(0, Math.floor(result.retryAfterS as number)) : null;
    await recorder.finishToolCall({ id: callId, state: 'failed', httpStatus: 429, resultSummary: { status: 'rate_limited', retry_after_s: retryAfterS } });
    return { kind: 'rate_limited', callId, tool: okDef.name, label: okLabel, retryAfterS };
  }
  const httpStatus = Number.isInteger(result.httpStatus) && (result.httpStatus as number) >= 100 && (result.httpStatus as number) <= 599 ? (result.httpStatus as number) : null;
  if (result.status === 'unknown' && okDef.class !== 'read') {
    // R53: the request may have done its work: unknown, never failed (the engine marks "maybe changed").
    const code = /^[a-z][a-z0-9_]{0,63}$/.test(result.code) ? result.code : 'unknown_outcome';
    await recordAfterWrite(() => recorder.finishToolCall({ id: callId, state: 'unknown_outcome', httpStatus, resultSummary: { status: 'unknown_outcome', code } }));
    return { kind: 'unknown_outcome', callId, tool: okDef.name, cls: okDef.class, label: okLabel, code };
  }
  if (result.status === 'failed' || result.status === 'unknown') {
    const code = /^[a-z][a-z0-9_]{0,63}$/.test(result.code) ? result.code : 'failed';
    const detail = result.status === 'failed' ? sanitizeDetail(result.detail) : undefined;
    // A draft whose handler threw may have written (the engine says "may have been saved"): its record
    // failing must not hide that. A read's failure is recorded as before.
    const finishFailed = () => recorder.finishToolCall({ id: callId, state: 'failed', httpStatus, resultSummary: { status: 'failed', code, ...(detail ?? {}) } });
    if (okDef.class === 'read') await finishFailed();
    else await recordAfterWrite(finishFailed);
    return { kind: 'failed', callId, tool: okDef.name, cls: okDef.class, label: okLabel, code, httpStatus, ...(detail ? { detail } : {}) };
  }
  let shaped: HikuShapedResult;
  try {
    shaped = okDef.shaper(result.raw, checked.args);
    if (!shaped || typeof shaped.data !== 'object' || shaped.data === null || Array.isArray(shaped.data)) throw new Error('shape');
  } catch {
    await recorder.finishToolCall({ id: callId, state: 'failed', httpStatus, resultSummary: { status: 'failed', code: 'shaper_error' } });
    return { kind: 'failed', callId, tool: okDef.name, cls: okDef.class, label: okLabel, code: 'shaper_error', httpStatus };
  }
  const finishOk = () => recorder.finishToolCall({ id: callId, state: 'ok', httpStatus, resultSummary: storedSummary(shaped.summary ?? shaped.data) });
  // A write that succeeded is reported as such even when its record cannot be written (R45).
  if (okDef.class === 'read') await finishOk();
  else await recordAfterWrite(finishOk);
  // Design 2.8: after every successful draft the engine (not the model) reads back. The stop check
  // runs again first: a lost lease throws (nothing more is written), a stop skips the read-back.
  let verification: HikuVerification | null = null;
  if (okDef.class === 'draft' && okDef.verify && input.beforeRun?.() !== 'stop') {
    verification = await runVerify(okDef.verify, { args: checked.args, raw: result.raw, ctx: toolCtx, mode: 'after_execute' }, timeoutMs);
    const v = verification;
    await recordAfterWrite(() => recorder.setToolCallVerification(callId, storedVerification(v)));
  }
  if (okDef.class === 'draft' && input.onDraftSaved) {
    try {
      await input.onDraftSaved({ tool: okDef.name, callId, args: checked.args, raw: result.raw, verification });
    } catch {
      // R71: not fail-closed for drafts; the caller reports a lost row, the saved draft stays.
    }
  }
  return { kind: 'ok', callId, tool: okDef.name, cls: okDef.class, label: okLabel, result: shaped, httpStatus, verification };
}
