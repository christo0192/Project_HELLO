/**
 * Ask Hiku: the closed tool registry (design 2.1) — the type and the mechanics only. No real tool is
 * registered in this slice; tests register fake read, draft and live tools.
 *
 * Every call, in this order, before any handler runs:
 *   1. per-step / per-turn limits (`HikuTurnToolLimits`)       -> step_tool_limit | turn_tool_limit | live_limit
 *   2. unknown name (the registry is a closed map)             -> unknown_tool
 *   3. the user's role is not one of the tool's roles          -> role_not_allowed
 *   4. the tool's capability switch is off                     -> switched_off
 *   5. the strict zod input schema refuses the args            -> invalid_args
 * A refused call is still recorded (one `hiku_tool_calls` row, state `refused`, the refusal code).
 *
 * Then: a `read` or `draft` tool runs its handler and the shaper reduces the raw answer to the
 * allow-listed, model-visible fields; a `live` tool NEVER runs its handler here: its `preview`
 * (server-side, side-effect free) is computed and the call is returned as a live proposal for the
 * engine to turn into a pending action (design section 4). Every call is recorded with its args
 * redacted (`redactForAudit`) and the sha256 of its canonical args; idempotent by (turn, step, idx).
 */

import { z } from 'zod';
import { redactForAudit } from '../../audit.js';
import type { HikuCapability } from '../config.js';
import { canonicalCopy, canonicalHash, canonicalJson } from '../canonical.js';
import { TOOL_NAME_RE } from '../envelope.js';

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
] as const;
export type HikuToolRefusal = (typeof HIKU_TOOL_REFUSALS)[number];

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
}

/** What a handler answers. `raw` is shaped before anything reaches the model. */
export type HikuHandlerResult =
  | { status: 'ok'; raw: unknown; httpStatus?: number }
  | { status: 'failed'; code: string; httpStatus?: number; raw?: unknown }
  | { status: 'rate_limited'; retryAfterS?: number };

/** The model-visible result of a tool: allow-listed fields only (design 2.1). */
export interface HikuShapedResult {
  data: Record<string, unknown>;
  /** Text written by others (a JD, agent instructions): rendered in random-boundary untrusted blocks. */
  untrusted?: Array<{ source: string; text: string }>;
  /** Stored as `result_summary` (defaults to `data`). */
  summary?: Record<string, unknown>;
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
  /** Short human label for the action log and the status line ("Reading the agents"). */
  label: (args: A) => string;
  handler: (args: A, ctx: HikuToolContext) => Promise<HikuHandlerResult>;
  shaper: (raw: unknown, args: A) => HikuShapedResult;
}

export interface HikuReadOrDraftTool<A = Record<string, unknown>> extends HikuToolBase<A> {
  class: 'read' | 'draft';
}

export interface HikuLiveTool<A = Record<string, unknown>> extends HikuToolBase<A> {
  class: 'live';
  /** Server-side, side-effect free preview from current state (design 4 step 1). */
  preview: (args: A, ctx: HikuToolContext) => Promise<HikuLivePreview | { status: 'failed'; code: string }>;
  materialFields: readonly string[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HikuToolDefinition = HikuReadOrDraftTool<any> | HikuLiveTool<any>;

export interface HikuToolAccess {
  role: HikuStaffRole;
  capabilities: Readonly<Record<HikuCapability, boolean>>;
}

export type HikuToolCheck =
  | { ok: true; def: HikuToolDefinition; args: Record<string, unknown> }
  | { ok: false; code: HikuToolRefusal; def: HikuToolDefinition | null };

function isStrictObject(schema: unknown): boolean {
  if (!(schema instanceof z.ZodObject)) return false;
  const catchall = (schema.def as { catchall?: unknown }).catchall;
  return catchall instanceof z.ZodNever;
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
      if (typeof def.handler !== 'function' || typeof def.shaper !== 'function' || typeof def.label !== 'function') {
        throw new Error(`hiku_tool_incomplete:${def.name}`);
      }
      if (def.description.includes('@') || def.description.trim() === '') throw new Error(`hiku_tool_description_invalid:${def.name}`);
      if (def.class === 'live') {
        if (typeof def.preview !== 'function') throw new Error(`hiku_tool_live_without_preview:${def.name}`);
        if (!Array.isArray(def.materialFields) || def.materialFields.length === 0) {
          throw new Error(`hiku_tool_live_without_material:${def.name}`);
        }
      }
      if (def.class === 'read' && def.capability !== 'reads') throw new Error(`hiku_tool_read_capability:${def.name}`);
      if (def.class !== 'read' && def.capability === 'reads') throw new Error(`hiku_tool_write_on_reads_switch:${def.name}`);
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
      .filter((def) => def.roles.includes(access.role) && access.capabilities[def.capability] === true)
      .map((def) => def.name);
  }

  /** Steps 2 to 5 of the order above. Pure: no handler runs. */
  check(call: { tool: string; args: unknown }, access: HikuToolAccess): HikuToolCheck {
    const def = typeof call.tool === 'string' ? this.tools.get(call.tool) : undefined;
    if (!def) return { ok: false, code: 'unknown_tool', def: null };
    if (!def.roles.includes(access.role)) return { ok: false, code: 'role_not_allowed', def };
    if (access.capabilities[def.capability] !== true) return { ok: false, code: 'switched_off', def };
    const parsed = def.input.safeParse(call.args);
    if (!parsed.success) return { ok: false, code: 'invalid_args', def };
    return { ok: true, def, args: parsed.data as Record<string, unknown> };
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

// ── recording ───────────────────────────────────────────────────────────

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
  startedAt: string;
  finishedAt: string | null;
}

export interface HikuToolCallFinish {
  id: string;
  state: Exclude<HikuToolCallState, 'executing'>;
  refusalCode?: string | null;
  httpStatus?: number | null;
  resultSummary?: Record<string, unknown> | null;
}

/** The part of the store the registry records through. */
export interface HikuToolRecorder {
  /** Insert-once by (turn_id, step, idx): on a repeat, the stored row and inserted=false. */
  insertToolCall(row: HikuNewToolCall): Promise<{ inserted: boolean; row: HikuToolCallRow }>;
  finishToolCall(finish: HikuToolCallFinish): Promise<void>;
}

export type HikuToolOutcome =
  | { kind: 'refused'; callId: string; code: HikuToolRefusal; tool: string; label: string | null }
  | { kind: 'ok'; callId: string; tool: string; cls: HikuToolClass; label: string; result: HikuShapedResult; httpStatus: number | null }
  | { kind: 'failed'; callId: string; tool: string; cls: HikuToolClass; label: string; code: string; httpStatus: number | null }
  | { kind: 'rate_limited'; callId: string; tool: string; label: string; retryAfterS: number | null }
  | {
      kind: 'live_proposal';
      callId: string;
      tool: string;
      label: string;
      args: Record<string, unknown>;
      argsHash: string;
      preview: Record<string, unknown>;
      previewHash: string;
      material: Record<string, unknown>;
    }
  | { kind: 'unknown_outcome'; callId: string; tool: string; label: string | null };

const RESULT_MAX_BYTES = 60_000;
/** The card (message `card`, at most 64 KiB in 0195) carries the preview plus a few fields. */
const PREVIEW_MAX_BYTES = 48_000;
const ARGS_MAX_BYTES = 200_000;

function labelOf(def: HikuToolDefinition, args: Record<string, unknown>): string {
  let label: string;
  try {
    label = String(def.label(args));
  } catch {
    label = def.name;
  }
  label = label.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  if (label === '') label = def.name;
  return label.length > 200 ? `${label.slice(0, 199)}…` : label;
}

/** Args as stored: redacted (redactForAudit), canonical, size-capped. */
export function storedArgs(args: unknown): Record<string, unknown> {
  const redacted = redactForAudit(args && typeof args === 'object' && !Array.isArray(args) ? args : {});
  let copy: Record<string, unknown>;
  try {
    copy = canonicalCopy((redacted ?? {}) as Record<string, unknown>);
  } catch {
    copy = { unserialisable: true };
  }
  return Buffer.byteLength(JSON.stringify(copy)) > ARGS_MAX_BYTES ? { truncated: true } : copy;
}

export function argsHashOf(args: unknown): string {
  try {
    return canonicalHash(args ?? {});
  } catch {
    return canonicalHash({ unserialisable: true });
  }
}

function summaryOf(result: HikuShapedResult): Record<string, unknown> {
  const summary = result.summary ?? result.data;
  try {
    const text = canonicalJson(summary);
    return Buffer.byteLength(text) > RESULT_MAX_BYTES ? { truncated: true } : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    return { unserialisable: true };
  }
}

function outcomeFromStored(row: HikuToolCallRow, def: HikuToolDefinition | undefined): HikuToolOutcome {
  const label = row.label ?? row.tool;
  switch (row.state) {
    case 'refused':
      return { kind: 'refused', callId: row.id, code: (row.refusalCode ?? 'unknown_tool') as HikuToolRefusal, tool: row.tool, label: row.label };
    case 'ok':
      return { kind: 'ok', callId: row.id, tool: row.tool, cls: row.class ?? 'read', label, result: { data: row.resultSummary ?? {} }, httpStatus: row.httpStatus };
    case 'failed':
      return { kind: 'failed', callId: row.id, tool: row.tool, cls: row.class ?? def?.class ?? 'read', label, code: 'failed', httpStatus: row.httpStatus };
    default:
      // executing (a crash mid-call), pending_confirmation or unknown_outcome: never run again.
      return { kind: 'unknown_outcome', callId: row.id, tool: row.tool, label: row.label };
  }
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
}

/** Run one tool call through every check, record it, and return what happened. */
export async function executeToolCall(input: ExecuteToolCallInput): Promise<HikuToolOutcome> {
  const { registry, limits, recorder, access, call, ctx } = input;
  const toolName = typeof call.tool === 'string' && call.tool.length > 0 ? call.tool.slice(0, 100) : 'unknown';
  const known = registry.get(toolName);
  const limitRefusal = input.forceRefusal ?? limits.admit(known?.class ?? null);
  const checked: HikuToolCheck = limitRefusal ? { ok: false, code: limitRefusal, def: known ?? null } : registry.check(call, access);
  const rawArgs = checked.ok ? checked.args : (call.args as Record<string, unknown>);
  const def = checked.ok ? checked.def : checked.def;
  // A refused call's args may not match the schema, so its label is the tool's name.
  const label = def ? (checked.ok ? labelOf(def, checked.args) : def.name) : null;

  const row: HikuNewToolCall = {
    id: input.newId(),
    turnId: ctx.turnId,
    conversationId: ctx.conversationId,
    userId: ctx.userId,
    step: ctx.step,
    idx: ctx.idx,
    tool: toolName,
    class: def ? def.class : null,
    args: storedArgs(rawArgs),
    argsHash: argsHashOf(rawArgs),
    state: checked.ok ? 'executing' : 'refused',
    refusalCode: checked.ok ? null : checked.code,
    label,
  };
  const recorded = await recorder.insertToolCall(row);
  if (!recorded.inserted) {
    const stored = outcomeFromStored(recorded.row, def ?? undefined);
    if (recorded.row.state === 'executing') {
      await recorder.finishToolCall({ id: recorded.row.id, state: 'unknown_outcome' });
    }
    return stored;
  }
  const callId = recorded.row.id;
  if (!checked.ok) return { kind: 'refused', callId, code: checked.code, tool: toolName, label };

  const toolCtx: HikuToolContext = { ...ctx, callId };
  const okDef = checked.def;
  const okLabel = label ?? okDef.name;

  if (okDef.class === 'live') {
    let preview: HikuLivePreview | { status: 'failed'; code: string };
    try {
      preview = await okDef.preview(checked.args, toolCtx);
    } catch {
      preview = { status: 'failed', code: 'preview_error' };
    }
    if ('status' in preview) {
      await recorder.finishToolCall({ id: callId, state: 'failed', resultSummary: { status: 'failed', code: preview.code } });
      return { kind: 'failed', callId, tool: okDef.name, cls: 'live', label: okLabel, code: preview.code, httpStatus: null };
    }
    const material: Record<string, unknown> = {};
    for (const field of okDef.materialFields) material[field] = preview.material[field] ?? null;
    let args: Record<string, unknown>;
    let previewCopy: Record<string, unknown>;
    try {
      args = canonicalCopy(checked.args);
      previewCopy = canonicalCopy(preview.preview);
      if (!previewCopy || typeof previewCopy !== 'object' || Array.isArray(previewCopy)) throw new Error('preview_shape');
      if (Buffer.byteLength(JSON.stringify(previewCopy)) > PREVIEW_MAX_BYTES) throw new Error('preview_too_large');
    } catch {
      await recorder.finishToolCall({ id: callId, state: 'failed', resultSummary: { status: 'failed', code: 'preview_invalid' } });
      return { kind: 'failed', callId, tool: okDef.name, cls: 'live', label: okLabel, code: 'preview_invalid', httpStatus: null };
    }
    return {
      kind: 'live_proposal',
      callId,
      tool: okDef.name,
      label: okLabel,
      args,
      argsHash: canonicalHash(args),
      preview: previewCopy,
      previewHash: canonicalHash(previewCopy),
      material,
    };
  }

  let result: HikuHandlerResult;
  try {
    result = await okDef.handler(checked.args, toolCtx);
  } catch {
    result = { status: 'failed', code: 'handler_error' };
  }
  if (result.status === 'rate_limited') {
    const retryAfterS = Number.isFinite(result.retryAfterS) ? Math.max(0, Math.floor(result.retryAfterS as number)) : null;
    await recorder.finishToolCall({ id: callId, state: 'failed', httpStatus: 429, resultSummary: { status: 'rate_limited', retry_after_s: retryAfterS } });
    return { kind: 'rate_limited', callId, tool: okDef.name, label: okLabel, retryAfterS };
  }
  const httpStatus = Number.isInteger(result.httpStatus) && (result.httpStatus as number) >= 100 && (result.httpStatus as number) <= 599 ? (result.httpStatus as number) : null;
  if (result.status === 'failed') {
    const code = /^[a-z][a-z0-9_]{0,63}$/.test(result.code) ? result.code : 'failed';
    await recorder.finishToolCall({ id: callId, state: 'failed', httpStatus, resultSummary: { status: 'failed', code } });
    return { kind: 'failed', callId, tool: okDef.name, cls: okDef.class, label: okLabel, code, httpStatus };
  }
  let shaped: HikuShapedResult;
  try {
    shaped = okDef.shaper(result.raw, checked.args);
    if (!shaped || typeof shaped.data !== 'object' || shaped.data === null || Array.isArray(shaped.data)) throw new Error('shape');
  } catch {
    await recorder.finishToolCall({ id: callId, state: 'failed', httpStatus, resultSummary: { status: 'failed', code: 'shaper_error' } });
    return { kind: 'failed', callId, tool: okDef.name, cls: okDef.class, label: okLabel, code: 'shaper_error', httpStatus };
  }
  await recorder.finishToolCall({ id: callId, state: 'ok', httpStatus, resultSummary: summaryOf(shaped) });
  return { kind: 'ok', callId, tool: okDef.name, cls: okDef.class, label: okLabel, result: shaped, httpStatus };
}
