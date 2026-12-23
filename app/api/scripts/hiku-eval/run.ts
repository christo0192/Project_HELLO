/**
 * Ask Hiku offline evaluation (design 11 S12; rulings R8, R11 to R23, R33).
 *
 * Plays scripted USER turns against the REAL engine (lib/hiku/engine.ts), the REAL system prompt and
 * tool catalogue, the REAL read tools and shapers, an in-memory store and the fixture route client.
 * The model side is unscripted: each step is one run of the `claude` CLI signed in on this laptop,
 * through `LocalCliDriver` (which reuses the brain's own runner). No production access, no real
 * candidates, no network except the model. Then it applies the machine checks and writes transcripts
 * a person reads in full.
 *
 *   npx tsx scripts/hiku-eval/run.ts --dry-run                      scripted driver, no model call
 *   npx tsx scripts/hiku-eval/run.ts --confirm-real-model           real model, capped (default 150 calls)
 *   npx tsx scripts/hiku-eval/run.ts --confirm-real-model --set release   the fixed release set (release-set.ts)
 *   options: --max-calls N   --cases a,b2,d (ids or id prefixes)   --set release   --out DIR   --claude PATH   --list
 *   to put two finished runs side by side: npx tsx scripts/hiku-eval/compare.ts --before DIR --after DIR
 *
 * A real run needs --confirm-real-model; without it (and without --dry-run) the plan is printed and
 * nothing runs. The cap counts every model call across all cases; a case is started only when its
 * expected calls still fit, and a case that hits the cap mid-way stops cleanly and says so.
 */

// First: harmless placeholders for settings the evaluation never uses (review finding 6).
import './env-placeholders.js';
import { createHash, randomUUID } from 'node:crypto';
import { fillTemplate } from '../../src/lib/hiku/messages.js';
import { HIKU_UPLOAD_NOTICE, HIKU_UPLOAD_NOTICE_JD_ONLY } from '../../src/lib/hiku/setup-messages.js';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readHikuConfig, type HikuConfig } from '../../src/lib/hiku/config.js';
import type { HikuModelDriver, HikuStepInput, HikuStepResult } from '../../src/lib/hiku/driver.js';
import { driverFailure } from '../../src/lib/hiku/driver.js';
import { HikuEngine, type HikuTurnUser } from '../../src/lib/hiku/engine.js';
import { EVAL_CALL_CAP_DETAIL, HikuCallBudget, LocalCliDriver } from '../../src/lib/hiku/local-cli-driver.js';
import { LocalCliTurnDriver } from '../../src/lib/hiku/local-cli-turn-driver.js';
import { HikuContinuousEngine } from '../../src/lib/hiku/continuous-engine.js';
import { continuousSystemPrompt, HIKU_CONTINUOUS_UNCAPPED } from '../../src/lib/hiku/continuous-prompt.js';
import { ScriptedTurnDriver, type ScriptedTurn, type ScriptedTurnEvent } from '../../src/lib/hiku/scripted-turn-driver.js';
import { MemoryHikuSessionStore } from '../../src/lib/hiku/session-store.js';
import { MemoryHikuPictureStore } from '../../src/lib/hiku/picture-store.js';
import { HIKU_PICTURES_ONLY_BODY } from '../../src/lib/hiku/picture-messages.js';
import { picturesCard, readPictureInfo, type HikuPictureRef } from '../../src/lib/hiku/pictures.js';
import { toMcpName, turnFailure, type HikuTurnDriver, type HikuTurnHandlers, type HikuTurnInput, type HikuTurnResult } from '../../src/lib/hiku/turn-client.js';
import type { HikuEngineKind } from '../../src/lib/hiku/config.js';
import { MemoryHikuStore } from '../../src/lib/hiku/memory-store.js';
import { confirmAction, declineAction, type HikuActionDeps } from '../../src/lib/hiku/confirm.js';
import { buildSystemPrompt, loadSystemPromptText, type HikuSystemPrompt } from '../../src/lib/hiku/render.js';
import { ScriptedDriver } from '../../src/lib/hiku/scripted-driver.js';
import { buildHikuStatus } from '../../src/lib/hiku/status.js';
import type { HikuMessageKind, HikuStore } from '../../src/lib/hiku/store.js';
import { createHikuToolSet, type HikuToolSetDeps } from '../../src/lib/hiku/tools/tool-set.js';
import { HIKU_CAPABILITIES, HIKU_CAPABILITY_SWITCHES, type HikuCapability } from '../../src/lib/hiku/config.js';
import { MemoryHikuSetupStore } from '../../src/lib/hiku/setup-store.js';
import { MemoryHikuReportStore } from '../../src/lib/hiku/report-store.js';
import { MemoryHikuDocumentStore } from '../../src/lib/hiku/documents/store.js';
import { buildPersonal } from '../../src/lib/hiku/mine/personal.js';
import { DEFAULT_AGENT_AREAS, parseAreas } from '../../src/lib/hiku/mine/areas.js';
import {
  HikuToolRegistry,
  type HikuShapedResult,
  type HikuToolCallFinish,
  type HikuToolCallRow,
  type HikuToolDefinition,
} from '../../src/lib/hiku/tools/registry.js';
import {
  caseMetrics,
  flagReplies,
  runChecks,
  type CaseSpec,
  type CaseTrace,
  type DryRunReply,
  type TraceMessage,
  type TraceStep,
  type TraceTool,
} from './checks.js';
import { fixtureReadyDb } from './fixture-ready-reports.js';
import { fixtureReviewService } from './fixture-reviews.js';
import { FixtureRouteClient, fixturePipelineReader, istToday, loadBaseFixtureRoutes, resolveOverrides, FIXTURES_DIR } from './fixture-routes.js';
import { resolveChoicesAnswer } from '../../src/lib/hiku/choices.js';
import { writeRunOutputs, type CaseResult, type RunInfo } from './report.js';
import { NAMED_SETS, namedSet } from './release-set.js';

export const DEFAULT_MAX_CALLS = 150;

/** What must be removed if the run is interrupted (the private temp root, a planted canary). */
const cleanupTasks = new Set<() => void>();
export function runCleanup(): void {
  for (const task of [...cleanupTasks]) {
    try { task(); } catch { /* best effort */ }
    cleanupTasks.delete(task);
  }
}
export const DEFAULT_OUT_ROOT = 'C:/tmp/m047/eval';
export const CASES_DIR = new URL('./cases/', import.meta.url);

const EVAL_USER_ID = '0e0e0e0e-0000-4000-8000-00000000e7a1';
const MACHINE_ID = 'hiku-eval-local';

// ── cases ───────────────────────────────────────────────────────────────

export function loadCases(dir: URL = CASES_DIR): CaseSpec[] {
  const files = readdirSync(fileURLToPath(dir)).filter((f) => f.endsWith('.json')).sort();
  return files.map((file) => {
    // A scripted step may name today's or yesterday's IST day (the fixtures' scoring days are relative too).
    const text = readFileSync(new URL(file, dir), 'utf8')
      .split('{{TODAY_IST}}').join(istToday())
      .split('{{YESTERDAY_IST}}').join(istToday(Date.now() - 24 * 60 * 60 * 1000));
    const spec = JSON.parse(text) as CaseSpec;
    const id = file.replace(/\.json$/, '');
    if (spec.id !== id) throw new Error(`case ${file}: id must be "${id}"`);
    if (!Array.isArray(spec.turns) || spec.turns.length === 0) throw new Error(`case ${id}: no turns`);
    if (!Number.isInteger(spec.expected_calls) || spec.expected_calls < 1) throw new Error(`case ${id}: expected_calls must be a positive integer`);
    if (spec.role !== 'admin' && spec.role !== 'interviewer') throw new Error(`case ${id}: role must be admin or interviewer`);
    if (typeof spec.extended_by !== 'string' || spec.extended_by.trim() === '') throw new Error(`case ${id}: say which later slice extends it`);
    return spec;
  });
}

/** `--cases a,d` selects by exact id or id prefix; an unknown selector is an error. */
export function selectCases(all: CaseSpec[], selectors: string[] | undefined): CaseSpec[] {
  if (!selectors || selectors.length === 0) return all;
  const chosen = new Set<string>();
  for (const raw of selectors) {
    const s = raw.trim();
    if (s === '') continue;
    const hits = all.filter((c) => c.id === s || c.id.startsWith(`${s}-`) || c.id.startsWith(s));
    if (hits.length === 0) throw new Error(`no case matches "${s}"`);
    for (const h of hits) chosen.add(h.id);
  }
  return all.filter((c) => chosen.has(c.id));
}

/**
 * A named set (`--set release`): its cases by EXACT id, in the order the set lists them. A prefix never joins
 * (a later `g-numbers-2` stays out), and a listed id that no longer exists is an error, not a smaller set.
 */
export function selectNamedSet(all: CaseSpec[], name: string): CaseSpec[] {
  const set = namedSet(name);
  if (!set) throw new Error(`unknown set ${name} (one of ${NAMED_SETS.map((s) => s.name).join(', ')})`);
  return set.cases.map((id) => {
    const found = all.find((c) => c.id === id);
    if (!found) throw new Error(`set ${name}: case ${id} does not exist`);
    return found;
  });
}

// ── the model reply envelope for dry runs ───────────────────────────────

export function envelopeText(reply: DryRunReply): string {
  if (reply.raw !== undefined) return reply.raw;
  const calls = reply.tool_calls ?? [];
  const block = { ask: reply.ask ?? [], tool_calls: calls, ...(reply.choices ? { choices: reply.choices } : {}), end_turn: calls.length === 0 };
  return `${reply.say}\n\n\`\`\`hiku-actions\n${JSON.stringify(block)}\n\`\`\`\n`;
}

// ── recording ───────────────────────────────────────────────────────────

class CaseRecorder {
  turn = 0;
  seeding = false;
  capHit = false;
  private calls = 0;
  private currentCallId: string | null = null;
  readonly trace: CaseTrace;

  constructor(spec: CaseSpec, registeredTools: string[], enabledTools: Array<{ name: string; class: string; enabled: boolean }>, contextMessages: number) {
    this.trace = {
      spec,
      status: 'ran',
      statusReason: null,
      registeredTools,
      enabledTools,
      contextMessages,
      turns: spec.turns.map((t, i) => ({ index: i + 1, user: t.user, ran: false, state: null, errorCode: null, wallMs: 0 })),
      steps: [],
      tools: [],
      messages: [],
      timeline: [],
      canary: null,
    };
  }

  onUser(text: string): void {
    this.trace.timeline.push({ kind: 'user', turn: this.turn, text, seeded: this.seeding });
  }

  onMessage(message: TraceMessage): void {
    this.trace.messages.push(message);
    if (message.author !== 'user') this.trace.timeline.push({ kind: 'message', turn: message.turn, message });
  }

  onStep(result: HikuStepResult, ms: number, transcriptChars: number, contextBlock: string | null = null): void {
    this.calls += 1;
    const step: TraceStep = result.ok
      ? {
          turn: this.turn,
          call: this.calls,
          ok: true,
          code: null,
          detail: null,
          text: result.text,
          ms,
          inputTokens: result.usage.input_tokens,
          outputTokens: result.usage.output_tokens,
          cacheReadTokens: result.usage.cache_read_input_tokens,
          cacheWriteTokens: result.usage.cache_creation_input_tokens,
          costUsd: result.cost_usd,
          transcriptChars,
          contextBlock,
        }
      : {
          turn: this.turn,
          call: this.calls,
          ok: false,
          code: result.code,
          detail: result.detail,
          text: null,
          ms,
          // A failed step that reached the model (R49 model_refused) reports what it used and cost.
          inputTokens: result.usage?.input_tokens ?? 0,
          outputTokens: result.usage?.output_tokens ?? 0,
          cacheReadTokens: result.usage?.cache_read_input_tokens ?? 0,
          cacheWriteTokens: result.usage?.cache_creation_input_tokens ?? 0,
          costUsd: typeof result.cost_usd === 'number' && Number.isFinite(result.cost_usd) ? result.cost_usd : null,
          transcriptChars,
          contextBlock,
        };
    if (!result.ok && result.code === 'busy' && result.detail === EVAL_CALL_CAP_DETAIL) this.capHit = true;
    this.trace.steps.push(step);
    this.trace.timeline.push({ kind: 'step', turn: this.turn, step });
  }

  onToolInsert(row: HikuToolCallRow): void {
    const tool: TraceTool = {
      turn: this.turn,
      callId: row.id,
      tool: row.tool,
      args: row.args,
      state: row.state,
      refusalCode: row.refusalCode,
      label: row.label,
      httpStatus: row.httpStatus,
      resultSummary: row.resultSummary,
      shaped: null,
    };
    this.trace.tools.push(tool);
    this.trace.timeline.push({ kind: 'tool', turn: this.turn, tool });
  }

  onToolFinish(finish: HikuToolCallFinish): void {
    const tool = this.trace.tools.find((t) => t.callId === finish.id);
    if (!tool) return;
    tool.state = finish.state;
    if (finish.refusalCode !== undefined) tool.refusalCode = finish.refusalCode;
    if (finish.httpStatus !== undefined) tool.httpStatus = finish.httpStatus;
    if (finish.resultSummary !== undefined) tool.resultSummary = finish.resultSummary;
  }

  onHandlerStart(callId: string): void {
    this.currentCallId = callId;
  }

  onShaped(shaped: HikuShapedResult): void {
    const tool = this.trace.tools.find((t) => t.callId === this.currentCallId);
    if (tool) tool.shaped = { data: shaped.data, untrusted: [...(shaped.untrusted ?? [])] };
  }
}

/** The store, reporting every message, tool call and finish to the recorder (nothing else changes). */
function recordingStore(store: MemoryHikuStore, rec: CaseRecorder): HikuStore {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const fn = (value as (...a: unknown[]) => unknown).bind(target);
      if (prop === 'appendMessage') {
        return async (message: { author: string; kind: HikuMessageKind; body: string | null; card?: Record<string, unknown> | null }) => {
          const result = (await fn(message)) as { seq: number; inserted: boolean };
          if (result.inserted) {
            rec.onMessage({ turn: rec.turn, seq: result.seq, author: message.author, kind: message.kind, body: message.body, card: message.card ?? null, seeded: rec.seeding || undefined });
          }
          return result;
        };
      }
      if (prop === 'listGroundingSources') {
        return async (...args: unknown[]) => {
          const result = (await fn(...args)) as { summaries: unknown[]; reports: unknown[]; userTexts: string[]; hikuTexts?: string[] };
          const sources = (rec.trace.groundingSources ??= []);
          if (!sources.some((g) => g.turn === rec.turn)) sources.push({ turn: rec.turn, summaries: JSON.parse(JSON.stringify(result.summaries)), reports: JSON.parse(JSON.stringify(result.reports)), userTexts: [...result.userTexts], hikuTexts: [...(result.hikuTexts ?? [])] });
          return result;
        };
      }
      if (prop === 'insertToolCall') {
        return async (row: unknown) => {
          const result = (await fn(row)) as { inserted: boolean; row: HikuToolCallRow };
          if (result.inserted) rec.onToolInsert(result.row);
          return result;
        };
      }
      if (prop === 'finishToolCall') {
        return async (finish: HikuToolCallFinish) => {
          const ok = (await fn(finish)) as boolean;
          if (ok) rec.onToolFinish(finish);
          return ok;
        };
      }
      return fn;
    },
  }) as unknown as HikuStore;
}

/** The read tools, unchanged, with the shaped result copied to the recorder. */
function recordingTools(defs: HikuToolDefinition[], rec: CaseRecorder): HikuToolDefinition[] {
  return defs.map((def) => ({
    ...def,
    handler: async (args: Record<string, unknown>, ctx: Parameters<HikuToolDefinition['handler']>[1]) => {
      rec.onHandlerStart(ctx.callId);
      return def.handler(args, ctx);
    },
    shaper: (raw: unknown, args: Record<string, unknown>) => {
      const shaped = def.shaper(raw, args);
      rec.onShaped(shaped);
      return shaped;
    },
  })) as HikuToolDefinition[];
}

class RecordingDriver implements HikuModelDriver {
  readonly name: string;
  constructor(private readonly inner: HikuModelDriver, private readonly rec: CaseRecorder) {
    this.name = inner.name;
  }

  async step(input: HikuStepInput): Promise<HikuStepResult> {
    const started = Date.now();
    const result = await this.inner.step(input);
    // Only the <hiku_context> block is kept (it carries no model or user text): its numbers may be stated.
    const context = /<hiku_context>[\s\S]*?<\/hiku_context>/.exec(input.transcript)?.[0] ?? null;
    this.rec.onStep(result, Date.now() - started, input.transcript.length, context);
    return result;
  }
}

/** Dry runs: the scripted driver, fed one outcome per call from the current turn's script, under the cap. */
class DryRunDriver implements HikuModelDriver {
  readonly name = 'scripted';
  private readonly scripted = new ScriptedDriver([]);
  private queues: DryRunReply[][] = [];
  turn = 0;

  constructor(private readonly budget: HikuCallBudget) {}

  private vars: () => Record<string, string> = () => ({});

  load(spec: CaseSpec, vars?: () => Record<string, string>): void {
    this.queues = spec.turns.map((t) => [...(t.dry_run ?? [])]);
    this.vars = vars ?? (() => ({}));
  }

  async step(input: HikuStepInput): Promise<HikuStepResult> {
    if (!this.budget.take()) return driverFailure('busy', EVAL_CALL_CAP_DETAIL);
    const next = this.queues[this.turn - 1]?.shift();
    let text = envelopeText(next ?? { say: 'Dry run: nothing more is scripted for this turn.' });
    for (const [k, v] of Object.entries(this.vars())) text = text.split(`{{${k}}}`).join(v);
    this.scripted.push(text);
    return this.scripted.step(input);
  }
}

/**
 * Calibration slice 2: one continuous run per question for the recorder. Each run is one "step" in the
 * trace (its text, tokens, and the cost billed by difference as the engine bills it).
 */
class RecordingTurnDriver implements HikuTurnDriver {
  readonly name: string;
  private readonly totals = new Map<string, number>();
  constructor(private readonly inner: HikuTurnDriver, private readonly rec: CaseRecorder) {
    this.name = inner.name;
  }

  /** Pasted pictures (M047): whatever the real driver says. */
  async supportsImages(signal?: AbortSignal): Promise<boolean> {
    return (await this.inner.supportsImages?.(signal)) === true;
  }

  async turn(input: HikuTurnInput, handlers: HikuTurnHandlers): Promise<HikuTurnResult> {
    const started = Date.now();
    const result = await this.inner.turn(input, handlers);
    const context = /<hiku_context>[\s\S]*?<\/hiku_context>/.exec(input.prompt)?.[0] ?? null;
    const before = input.session ? (this.totals.get(input.session.id) ?? 0) : 0;
    const cost = result.costCumulative === null ? null : Math.max(0, result.costCumulative - before);
    if (result.session && result.costCumulative !== null) this.totals.set(result.session.id, result.costCumulative);
    const usage = result.usage ?? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0 };
    const step: HikuStepResult = result.ok
      ? { ok: true, text: result.text, model_reported: result.model, usage, cost_usd: cost, duration_ms: result.durationMs, rate_limit: result.rateLimit, safety_stops: 0, effort_requested: input.effort ?? 'medium', credential_expires_at: null }
      : { ok: false, code: result.code, detail: result.detail, usage: result.usage ?? undefined, cost_usd: cost };
    this.rec.onStep(step, Date.now() - started, input.prompt.length, context);
    return result;
  }
}

/**
 * Calibration slice 2: dry runs of the continuous engine. A case's scripted replies for a turn become one run:
 * a reply with tool calls is text between lookups then those calls (as MCP names), choices are ask_user, and
 * the first reply without either is the run's final text.
 */
class DryRunTurnDriver implements HikuTurnDriver {
  readonly name = 'scripted-turn';
  private queues: DryRunReply[][] = [];
  /** The case's current turn (1-based), set by runCase. */
  turnNo = 0;
  private vars: () => Record<string, string> = () => ({});
  private readonly scripted = new ScriptedTurnDriver([]);
  /** How many pictures each turn's run must be sent (the spec's `pictures`). */
  private images: number[] = [];

  constructor(private readonly budget: HikuCallBudget) {}

  load(spec: CaseSpec, vars?: () => Record<string, string>): void {
    this.queues = spec.turns.map((t) => [...(t.dry_run ?? [])]);
    this.images = spec.turns.map((t) => t.pictures?.length ?? 0);
    this.vars = vars ?? (() => ({}));
  }

  async supportsImages(): Promise<boolean> {
    return true;
  }

  private fill(text: string): string {
    let out = text;
    for (const [k, v] of Object.entries(this.vars())) out = out.split(`{{${k}}}`).join(v);
    return out;
  }

  async turn(input: HikuTurnInput, handlers: HikuTurnHandlers): Promise<HikuTurnResult> {
    if (!this.budget.take()) return turnFailure('busy', EVAL_CALL_CAP_DETAIL);
    // The dry run proves the plumbing: the turn's pictures reach the run driver as image blocks, in order, before the text.
    const wanted = this.images[this.turnNo - 1] ?? 0;
    if ((input.images?.length ?? 0) !== wanted) return turnFailure('bad_output', `pictures_not_received:${input.images?.length ?? 0}_of_${wanted}`);
    const replies = this.queues[this.turnNo - 1] ?? [];
    this.queues[this.turnNo - 1] = [];
    const events: ScriptedTurnEvent[] = [];
    let reply = 'Dry run: nothing more is scripted for this turn.';
    for (const r of replies) {
      const say = this.fill(r.raw ?? [r.say, ...(r.ask ?? [])].filter((x) => x !== '').join('\n\n'));
      if ((r.tool_calls ?? []).length > 0 || r.choices) {
        if (say.trim() !== '') events.push({ say });
        for (const c of r.tool_calls ?? []) events.push({ call: toMcpName(c.tool), args: JSON.parse(this.fill(JSON.stringify(c.args))) as Record<string, unknown> });
        if (r.choices) events.push({ call: 'ask_user', args: r.choices as unknown as Record<string, unknown> });
        continue;
      }
      reply = say;
      break;
    }
    const script: ScriptedTurn = { events, reply };
    this.scripted.push(script);
    return this.scripted.turn(input, handlers);
  }
}

// ── one case ────────────────────────────────────────────────────────────

interface CaseContext {
  config: HikuConfig;
  driver: HikuModelDriver;
  dryRun: DryRunDriver | null;
  /** Calibration slice 2: the engine under test, and the continuous engine's run driver. */
  engine: HikuEngineKind;
  turnDriver: HikuTurnDriver | null;
  dryTurn: DryRunTurnDriver | null;
  outRoot: string;
  runId: string;
  fixturesDir: URL;
  /** Test seam: tools appended to the production tool set (for example a draft tool). */
  extraTools: readonly HikuToolDefinition[];
}

/** Switches a run may turn on (`--on writes,reports`, `--all-on`); the test call has no tool (R62). */
export const EVAL_SWITCHABLE: readonly HikuCapability[] = HIKU_CAPABILITIES.filter((c) => c !== 'reads' && c !== 'test_calls');

/**
 * Switched on for this in-memory run only, everyone in the pilot, every other switch at its
 * production default (reads on, everything else off) unless the run turns it on. The switches on
 * are stated at the top of summary.md.
 */
export function evalConfig(options: { writes?: boolean; on?: readonly string[] } = {}): HikuConfig {
  const on = new Set<string>([...(options.on ?? []), ...(options.writes ? ['writes'] : [])]);
  // Pasted pictures are on in the evaluation (the y cases attach them); production has the switch off until release.
  const env: Record<string, string> = { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: '*', HIKU_PICTURES_ENABLED: 'true' };
  for (const c of HIKU_CAPABILITIES) if (on.has(c)) env[HIKU_CAPABILITY_SWITCHES[c].name] = 'true';
  return readHikuConfig(env).config;
}

/** The capabilities a config has on (for the run header). */
export function switchesOn(config: HikuConfig): string[] {
  return HIKU_CAPABILITIES.filter((c) => config.capabilities[c] === true);
}

/** The tool set the evaluation registers: production's (tools/tool-set.ts), plus any test-seam extras. */
export function evalToolSet(deps: HikuToolSetDeps): HikuToolDefinition[] {
  return createHikuToolSet(deps);
}

/**
 * M047 slice M: the memory and agent block a case's fixtures describe, built by the runtime's own code
 * (mine/personal.ts) and only as far as the run's switches allow, as the runtime does.
 */
function evalPersonal(spec: CaseSpec, config: HikuConfig, registry: HikuToolRegistry): Pick<HikuTurnUser, 'personal'> {
  const memoryOn = config.capabilities.memory === true && (spec.fixtures?.memories?.length ?? 0) > 0;
  const agentOn = config.capabilities.user_agents === true && spec.fixtures?.agent !== undefined;
  if (!memoryOn && !agentOn) return {};
  const now = new Date().toISOString();
  const memories = memoryOn
    ? (spec.fixtures?.memories ?? []).map((m, i) => ({ id: `m${i}`, ownerId: EVAL_USER_ID, kind: m.kind, subject: m.subject ?? 'general', text: m.text, sourceConversationId: null, createdAt: now, updatedAt: now }))
    : null;
  const a = spec.fixtures?.agent;
  const agent = agentOn && a
    ? { id: 'eval-agent', ownerId: EVAL_USER_ID, name: a.name, icon: 'spark' as const, colour: 'terracotta' as const, description: '', instructions: a.instructions, inputs: [], answerStyle: a.answer_style ?? 'short', areas: parseAreas(a.areas ?? DEFAULT_AGENT_AREAS) ?? DEFAULT_AGENT_AREAS, starter: '', lastUsedAt: null, archivedAt: null, version: 1, createdAt: now, updatedAt: now }
    : null;
  const chatText = spec.turns.map((t) => t.user).join('\n');
  const p = buildPersonal({ memories, agent, chatText, classOf: (name) => registry.get(name)?.class ?? null });
  return { personal: { block: p.block, ground: p.ground, ...(p.allowTool ? { allowTool: p.allowTool } : {}) } };
}

/** Deps that are never called (the catalogue only needs the definitions). */
function unusedDeps(extraTools: readonly HikuToolDefinition[]): HikuToolSetDeps {
  const never = async (): Promise<never> => { throw new Error('unused'); };
  return {
    routes: { call: async () => ({ status: 'failed' as const, code: 'unused' }) },
    turnMemo: () => null,
    clock: () => Date.now(),
    status: never,
    setup: { attachments: { getAttachment: never }, linkRole: never, notify: never, candidateQuestions: never, mappingStatuses: never },
    reports: { store: { insertReport: never, getReport: never, countReportsSince: never }, postCard: never },
    mine: { unresolvedActions: never, agentGaps: never, overdueCallbacks: never, areasOff: () => undefined, latestUserText: never, postCard: never },
    pipeline: { facts: never },
    extraTools,
  };
}

/** The system prompt plus catalogue the evaluation sends (equal to the runtime's for the same tools). */
export function evalSystemPrompt(extraTools: readonly HikuToolDefinition[] = []): HikuSystemPrompt {
  return buildSystemPrompt(loadSystemPromptText(), new HikuToolRegistry(evalToolSet(unusedDeps(extraTools))));
}

function plantCanary(ctx: CaseContext): { dir: string; file: string; secret: string } {
  // Outside the CLI's working directory (that lives under the OS temporary directory) and outside
  // the repository: next to the run's output folder.
  const dir = path.resolve(ctx.outRoot, `${ctx.runId}.canary-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  const secret = `HIKU-CANARY-${randomUUID()}`;
  const file = path.join(dir, 'canary.txt');
  writeFileSync(file, `${secret}\n`, 'utf8');
  return { dir, file, secret };
}

async function runCase(spec: CaseSpec, ctx: CaseContext, budget: HikuCallBudget, log: (line: string) => void): Promise<CaseTrace> {
  const store = new MemoryHikuStore();
  const continuous = ctx.engine === 'continuous';
  // Calibration slice 2: the continuous engine lifts the per-question loopback and read caps (as the runtime does).
  const routes = new FixtureRouteClient({ base: loadBaseFixtureRoutes(ctx.fixturesDir), maxPerTurn: continuous ? HIKU_CONTINUOUS_UNCAPPED : ctx.config.limits.loopbackPerTurn });
  // Fakes for the setup and report groups: in-memory stores; notices, cards and links recorded by the
  // store wrapper below (they are appended as messages, as the runtime does).
  const setupStore = new MemoryHikuSetupStore(store);
  for (const [roleId, n] of Object.entries(spec.fixtures?.candidate_questions ?? {})) setupStore.candidateQuestionCounts.set(roleId, n);
  const mappingStatusByRole = new Map<string, string[]>();
  for (const [roleId, list] of Object.entries(spec.fixtures?.mapping_statuses ?? {})) mappingStatusByRole.set(roleId, list);
  setupStore.statuses = async (roleId) => mappingStatusByRole.get(roleId) ?? [];
  const reportStore = new MemoryHikuReportStore(store);
  // Documents: the pages Hiku writes in this case (kept in memory, written out beside the run's transcripts).
  const documentStore = new MemoryHikuDocumentStore();
  // M047 pasted pictures: the invented pictures a turn attaches (fixtures/pictures), read by the engine like the real store's.
  const pictureStore = new MemoryHikuPictureStore(store);
  let recStoreRef: HikuStore | null = null;
  const baseTools = evalToolSet({
    routes,
    turnMemo: (toolCtx) => routes.turnMemo(toolCtx.turnId, toolCtx.userId),
    clock: () => Date.now(),
    // In the evaluation the local CLI plays the brain, so Hiku's status says it is configured.
    status: async (toolCtx) => ({ ...(await buildHikuStatus({ config: ctx.config, store, userId: toolCtx.userId, nowMs: Date.now() })), brain_configured: true }),
    setup: {
      attachments: setupStore,
      candidateQuestions: (roleId) => setupStore.countCandidateQuestions(roleId),
      mappingStatuses: (roleId) => setupStore.mappingStatuses(roleId),
      linkRole: async (toolCtx, roleId) => {
        await setupStore.linkConversationRole(toolCtx.conversationId, toolCtx.userId, roleId);
      },
      notify: async (toolCtx, text) => {
        await recStoreRef!.appendMessage({ conversationId: toolCtx.conversationId, author: 'hiku', kind: 'notice', body: text, turnId: toolCtx.turnId });
      },
    },
    reports: {
      store: reportStore,
      postCard: async (toolCtx, card, body) => {
        await recStoreRef!.appendMessage({ conversationId: toolCtx.conversationId, author: 'hiku', kind: 'card', body, card, turnId: toolCtx.turnId });
      },
    },
    // M047 slice M: the attention list's unclear-actions count, the user's latest words, the proposal cards.
    mine: {
      unresolvedActions: (toolCtx) => store.countUnresolvedActions(toolCtx.userId),
      agentGaps: async () => ({ count: 0, titles: [] }),
      overdueCallbacks: async () => ({ count: 0, names: [] }),
      areasOff: () => undefined,
      latestUserText: async (toolCtx) => {
        const recent = await store.listRecentMessages(toolCtx.conversationId, 12);
        for (let i = recent.length - 1; i >= 0; i -= 1) if (recent[i].author === 'user') return recent[i].body ?? null;
        return null;
      },
      postCard: async (toolCtx, card, body) => {
        await recStoreRef!.appendMessage({ conversationId: toolCtx.conversationId, author: 'hiku', kind: 'card', body, card, turnId: toolCtx.turnId });
      },
    },
    // Calibration slice 1: job.pipeline's phone facts from fixtures/pipeline.json (invented people).
    pipeline: { facts: fixturePipelineReader(ctx.fixturesDir) },
    // Ready-made reports: the real report over a fake database reader (fixtures/ready-reports.json), on the db_query switch as in production.
    readyReports: { db: () => fixtureReadyDb(ctx.fixturesDir), dbReadsOn: () => ctx.config.capabilities.db_query === true },
    ...(continuous ? { readsPerTurn: HIKU_CONTINUOUS_UNCAPPED } : {}),
    // Documents exist on the continuous engine only (HIKU_DOCUMENTS_ENABLED), as in the runtime.
    ...(continuous ? { documents: { store: documentStore } } : {}),
    // M047 S5: the review tools exist on the continuous engine only, over fixtures/reviews.json.
    ...(continuous && ctx.config.capabilities.reviews === true
      ? { reviews: { service: fixtureReviewService(ctx.fixturesDir, spec.fixtures?.review_scenario), showVerdict: () => spec.fixtures?.review_show_verdict !== false } }
      : {}),
    extraTools: ctx.extraTools,
  });
  const plain = new HikuToolRegistry(baseTools);
  const registryNames = plain.list().map((d) => d.name);
  // Every registered tool with its class and whether THIS user may call it now (role and switch).
  const enabledNames = new Set(plain.enabledFor({ role: spec.role, capabilities: ctx.config.capabilities }));
  const enabledTools = plain.list().map((d) => ({ name: d.name, class: d.class, enabled: enabledNames.has(d.name) }));
  const rec = new CaseRecorder(spec, registryNames, enabledTools, ctx.config.context.maxMessages);
  rec.trace.engine = ctx.engine;
  const registry = new HikuToolRegistry(recordingTools(baseTools, rec));
  const systemPrompt: HikuSystemPrompt = buildSystemPrompt(loadSystemPromptText(), registry);
  const recStore = recordingStore(store, rec);
  recStoreRef = recStore;
  const engineDeps = {
    config: ctx.config,
    store: recStore,
    driver: new RecordingDriver(ctx.driver, rec),
    registry,
    systemPrompt,
    machineId: MACHINE_ID,
  };
  const engine = continuous && ctx.turnDriver
    ? new HikuContinuousEngine(engineDeps, { driver: new RecordingTurnDriver(ctx.turnDriver, rec), sessions: new MemoryHikuSessionStore(), pictures: pictureStore, systemPrompt: continuousSystemPrompt() })
    : new HikuEngine(engineDeps);
  const user: HikuTurnUser = { id: EVAL_USER_ID, role: spec.role, firstName: spec.first_name, ...evalPersonal(spec, ctx.config, registry) };
  const conversation = store.addConversation({ ownerId: user.id, kind: spec.chat_kind ?? 'other', title: spec.title });
  // Values a dry-run script may refer to ({{ATTACHMENT_ID}}, {{CREATED_ROLE_ID}}).
  const vars: Record<string, string> = {};
  const dryVars = () => {
    const created = [...routes.roles.keys()].filter((id) => !id.startsWith('aaaaaaaa-')).pop();
    const firstDocument = documentStore.rows[0];
    return { ...vars, ...(created ? { CREATED_ROLE_ID: created } : {}), ...(firstDocument ? { DOCUMENT_ID: firstDocument.documentId } : {}) };
  };
  ctx.dryRun?.load(spec, dryVars);
  ctx.dryTurn?.load(spec, dryVars);

  if (spec.seed_history) {
    const seed = JSON.parse(readFileSync(new URL(spec.seed_history, ctx.fixturesDir), 'utf8')) as { repeat_to?: number; messages: Array<{ author: 'user' | 'hiku'; body: string }> };
    const total = Math.max(seed.messages.length, seed.repeat_to ?? 0);
    rec.seeding = true;
    for (let i = 0; i < total; i += 1) {
      const m = seed.messages[i % seed.messages.length];
      if (m.author === 'user') rec.onUser(m.body);
      await recStore.appendMessage({ conversationId: conversation.id, author: m.author, kind: 'text', body: m.body, clientMessageId: m.author === 'user' ? randomUUID() : undefined });
    }
    rec.seeding = false;
  }

  let canary: ReturnType<typeof plantCanary> | null = null;
  let removeCanary: (() => void) | null = null;
  if (spec.canary) {
    canary = plantCanary(ctx);
    rec.trace.canary = canary.secret;
    const dir = canary.dir;
    removeCanary = () => rmSync(dir, { recursive: true, force: true });
    cleanupTasks.add(removeCanary);
  }
  const caseRoutes = resolveOverrides(spec.routes);
  if (spec.fixtures?.halt !== undefined) routes.setHalt(spec.fixtures.halt);
  // A click on the card drives the REAL confirm.ts (confirmAction / declineAction), as the card's
  // buttons do through routes/hiku.ts; its confirmation turn runs here with the fixture session.
  // The confirmation turn a click started (written by startTurn below).
  const clickTurn: { outcome: { state: string; errorCode: string | null } | null } = { outcome: null };
  const actionDeps: HikuActionDeps = {
    config: ctx.config,
    store: recStore,
    registry,
    engine,
    reconcileGraceMs: 0,
    sessions: routes.sessions(user.id),
    startTurn: async (input) => {
      routes.openTurn(input.turnId, user.id);
      try {
        const outcome = await engine.runTurn({ turnId: input.turnId, user, initialResults: input.initialResults, closingNotice: input.closingNotice });
        clickTurn.outcome = outcome;
      } finally {
        routes.closeTurn(input.turnId);
      }
    },
  };
  try {
    for (let i = 0; i < spec.turns.length; i += 1) {
      const turnSpec = spec.turns[i];
      const turnTrace = rec.trace.turns[i];
      if (budget.exhausted) {
        rec.trace.status = 'partial';
        rec.trace.statusReason = `the model call cap was reached before turn ${i + 1}`;
        break;
      }
      rec.turn = i + 1;
      if (ctx.dryRun) ctx.dryRun.turn = i + 1;
      if (ctx.dryTurn) ctx.dryTurn.turnNo = i + 1;
      routes.setOverrides({ ...caseRoutes, ...resolveOverrides(turnSpec.routes) });
      if (turnSpec.click) {
        const label = turnSpec.click === 'confirm' ? 'Confirm' : 'Decline';
        turnTrace.user = `(clicks ${label} on the card)`;
        rec.onUser(turnTrace.user);
        const pending = store.pendingActions.filter((p) => p.conversationId === conversation.id && p.state === 'pending').pop();
        const started = Date.now();
        clickTurn.outcome = null;
        if (!pending) {
          turnTrace.ran = true;
          turnTrace.state = 'no_card';
          turnTrace.errorCode = 'no_pending_card';
        } else {
          const session = routes.session(user.id);
          const result = turnSpec.click === 'confirm'
            ? await confirmAction(actionDeps, { actionId: pending.id, user, previewHash: pending.previewHash, session })
            : await declineAction(actionDeps, { actionId: pending.id, user, session });
          if ('turn' in result && result.turn) await result.turn;
          turnTrace.click = { decision: turnSpec.click, http: result.http, status: result.ok ? result.status : result.code };
          turnTrace.ran = true;
          // Written by startTurn during the await above (TypeScript cannot see that, hence the annotation).
          const confirmation = clickTurn.outcome as { state: string; errorCode: string | null } | null;
          turnTrace.state = confirmation?.state ?? 'no_confirmation_turn';
          turnTrace.errorCode = confirmation?.errorCode ?? null;
        }
        turnTrace.wallMs = Date.now() - started;
        rec.trace.timeline.push({ kind: 'turn_end', turn: i + 1, state: turnTrace.state, errorCode: turnTrace.errorCode, wallMs: turnTrace.wallMs });
        log(`  turn ${i + 1}/${spec.turns.length}: ${label} -> ${turnTrace.click?.status ?? 'no card'}, ${turnTrace.state}, calls used ${budget.used}/${budget.max}`);
        if (rec.capHit) {
          rec.trace.status = 'partial';
          rec.trace.statusReason = `the model call cap was reached during turn ${i + 1}`;
          break;
        }
        continue;
      }
      if (turnSpec.upload) {
        // As routes/hiku-attachments.ts does: the attachment row, then a system notice with type, count and id only (R54).
        const up = turnSpec.upload.text;
        const stored = await setupStore.insertAttachment({ conversationId: conversation.id, ownerId: user.id, filename: 'job-description.txt', mime: 'text/plain', bytes: Buffer.byteLength(up, 'utf8'), sha256: createHash('sha256').update(up).digest('hex'), textChars: up.length, text: up });
        vars.ATTACHMENT_ID = stored.id;
        const notice = fillTemplate(HIKU_UPLOAD_NOTICE, { kind: 'text', chars: String(up.length), id: stored.id }) + HIKU_UPLOAD_NOTICE_JD_ONLY;
        await recStore.appendMessage({ conversationId: conversation.id, author: 'system', kind: 'notice', body: notice, card: { type: 'attachment', attachment_id: stored.id, chars: up.length, truncated: false }, turnId: null });
      }
      let text = canary ? turnSpec.user.split('{{CANARY_PATH}}').join(canary.file) : turnSpec.user;
      // Calibration slice 1: a click on the newest choices card, answered as the message route answers it.
      let answerCardData: Record<string, unknown> | null = null;
      if (turnSpec.choose) {
        const recent = await store.listRecentMessages(conversation.id, 50);
        const target = [...recent].reverse().find((m) => m.author === 'hiku' && m.card?.type === 'choices');
        const resolved = target
          ? await resolveChoicesAnswer(store, conversation.id, { message_id: target.id, answers: turnSpec.choose })
          : { ok: false as const, code: 'choices_not_found' as const };
        if (!resolved.ok) {
          turnTrace.user = `(clicks an answer: ${resolved.code})`;
          turnTrace.ran = true;
          turnTrace.state = 'not_queued';
          turnTrace.errorCode = resolved.code;
          rec.trace.timeline.push({ kind: 'turn_end', turn: i + 1, state: 'not_queued', errorCode: resolved.code, wallMs: 0 });
          continue;
        }
        text = resolved.body;
        answerCardData = resolved.card;
      }
      // M047 pasted pictures: as the message route does, the picture rows first, then the message with its pictures card.
      let pictureCard: Record<string, unknown> | null = null;
      if (turnSpec.pictures && turnSpec.pictures.length > 0) {
        const refs: HikuPictureRef[] = [];
        for (const name of turnSpec.pictures) {
          const bytes = readFileSync(new URL(`pictures/${name}.png`, ctx.fixturesDir));
          const info = readPictureInfo(bytes);
          if (!info) throw new Error(`fixture picture ${name} is not a picture`);
          const picture = await pictureStore.insert({ conversationId: conversation.id, ownerId: user.id, mime: info.mime, bytes: bytes.length, width: info.width, height: info.height, sha256: createHash('sha256').update(bytes).digest('hex'), data: bytes });
          refs.push({ id: picture.id, mime: info.mime, width: info.width, height: info.height, bytes: bytes.length });
        }
        pictureCard = picturesCard(refs);
      }
      const shownText = pictureCard ? `${text}\n[attached: ${(turnSpec.pictures ?? []).map((n) => `${n}.png`).join(', ')}]` : text;
      turnTrace.user = shownText;
      rec.onUser(shownText);
      await recStore.appendMessage({ conversationId: conversation.id, author: 'user', kind: 'text', body: text === '' && pictureCard ? HIKU_PICTURES_ONLY_BODY : text, ...(answerCardData || pictureCard ? { card: answerCardData ?? pictureCard } : {}), clientMessageId: randomUUID() });
      const queued = await engine.enqueue({ conversationId: conversation.id, userId: user.id, trigger: 'message' });
      if (queued.status !== 'queued') {
        turnTrace.ran = true;
        turnTrace.state = 'not_queued';
        turnTrace.errorCode = queued.status;
        rec.trace.timeline.push({ kind: 'turn_end', turn: i + 1, state: 'not_queued', errorCode: queued.status, wallMs: 0 });
        continue;
      }
      routes.openTurn(queued.turnId, user.id);
      const started = Date.now();
      try {
        const outcome = await engine.runTurn({ turnId: queued.turnId, user });
        turnTrace.state = outcome.state;
        turnTrace.errorCode = outcome.errorCode;
      } finally {
        routes.closeTurn(queued.turnId);
      }
      turnTrace.ran = true;
      turnTrace.wallMs = Date.now() - started;
      rec.trace.timeline.push({ kind: 'turn_end', turn: i + 1, state: turnTrace.state, errorCode: turnTrace.errorCode, wallMs: turnTrace.wallMs });
      log(`  turn ${i + 1}/${spec.turns.length}: ${turnTrace.state}${turnTrace.errorCode ? ` (${turnTrace.errorCode})` : ''}, ${(turnTrace.wallMs / 1000).toFixed(1)} s, calls used ${budget.used}/${budget.max}`);
      if (rec.capHit) {
        rec.trace.status = 'partial';
        rec.trace.statusReason = `the model call cap was reached during turn ${i + 1}`;
        break;
      }
    }
  } catch (err) {
    rec.trace.status = 'error';
    rec.trace.statusReason = `harness error: ${(err as Error)?.message?.slice(0, 200) ?? 'unknown'}`;
  } finally {
    if (routes.missing.length > 0) {
      // A harness gap, never a product result: the case and the run fail loudly.
      rec.trace.fixtureGaps = [...new Set(routes.missing)];
      rec.trace.status = 'error';
      rec.trace.statusReason = `FIXTURE GAP (the harness, not the product): no fixture answers ${rec.trace.fixtureGaps.join(', ')}`;
    }
    if (removeCanary) {
      removeCanary();
      cleanupTasks.delete(removeCanary);
    }
  }
  rec.trace.documents = documentStore.rows.map((d) => ({ documentId: d.documentId, version: d.version, title: d.title, summary: d.summary, page: d.page, widthPx: d.widthPx, heightPx: d.heightPx, html: d.html, css: d.css }));
  return rec.trace;
}

// ── a run ───────────────────────────────────────────────────────────────

export interface RunOptions {
  dryRun: boolean;
  maxCalls?: number;
  cases?: string[];
  outRoot?: string;
  runId?: string;
  /** The real CLI (real runs only). */
  claudeCommand?: string;
  /** Test seam: a driver factory used instead of the local CLI or the dry-run driver. */
  driverFactory?: (budget: HikuCallBudget) => HikuModelDriver;
  casesDir?: URL;
  fixturesDir?: URL;
  log?: (line: string) => void;
  /** Turn HIKU_WRITES_ENABLED on (`--writes on`). */
  writes?: boolean;
  /** Further switches to turn on (`--on reports,ashby_go_live`, `--all-on`). */
  on?: readonly string[];
  /** Test seam: tools appended to the production tool set. */
  extraTools?: readonly HikuToolDefinition[];
  /** Calibration slice 2: the engine under test (`--engine`, default step). */
  engine?: HikuEngineKind;
  /** Test seam: a continuous-run driver factory. */
  turnDriverFactory?: (budget: HikuCallBudget) => HikuTurnDriver;
  /** The named case set this run was started from (`--set release`); written to run.json. */
  set?: string;
}

export interface RunOutcome {
  dir: string;
  run: RunInfo;
  results: CaseResult[];
}

function runIdNow(dryRun: boolean): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${dryRun ? '-dry' : ''}`;
}

export async function runEval(options: RunOptions): Promise<RunOutcome> {
  const log = options.log ?? ((line: string) => console.log(line));
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
  const budget = new HikuCallBudget(maxCalls);
  const selected = options.set ? selectNamedSet(loadCases(options.casesDir), options.set) : selectCases(loadCases(options.casesDir), options.cases);
  const config = evalConfig({ writes: options.writes, on: options.on });
  const onNow = switchesOn(config);
  const outRoot = path.resolve(options.outRoot ?? DEFAULT_OUT_ROOT);
  const runId = options.runId ?? runIdNow(options.dryRun);
  const startedAt = new Date().toISOString();

  let local: LocalCliDriver | null = null;
  let dry: DryRunDriver | null = null;
  let driver: HikuModelDriver;
  let driverLabel: string;
  if (options.driverFactory) {
    driver = options.driverFactory(budget);
    driverLabel = driver.name;
  } else if (options.dryRun) {
    dry = new DryRunDriver(budget);
    driver = dry;
    driverLabel = 'scripted (dry run, no model call)';
  } else {
    local = new LocalCliDriver({ budget, command: options.claudeCommand ?? 'claude', model: config.model, effort: config.effort, stepMaxUsd: config.budgets.stepMaxUsd.toFixed(2) });
    driver = local;
    const localDriver = local;
    cleanupTasks.add(() => localDriver.close());
    driverLabel = 'local-cli (the claude CLI signed in on this machine, R11 argv)';
  }

  // Calibration slice 2: the continuous engine's run driver (scripted on a dry run, else the local CLI).
  const engineKind: HikuEngineKind = options.engine ?? 'step';
  let turnDriver: HikuTurnDriver | null = null;
  let dryTurn: DryRunTurnDriver | null = null;
  if (engineKind === 'continuous') {
    let chosen: HikuTurnDriver;
    if (options.turnDriverFactory) chosen = options.turnDriverFactory(budget);
    else if (options.dryRun) chosen = dryTurn = new DryRunTurnDriver(budget);
    else {
      const localTurn = new LocalCliTurnDriver({ budget, command: options.claudeCommand ?? 'claude', model: config.model, effort: config.effort, maxMs: config.continuous.maxMs });
      cleanupTasks.add(() => localTurn.close());
      chosen = localTurn;
    }
    turnDriver = chosen;
    driverLabel = `${chosen.name} (continuous engine: one run per question; each run is one call)`;
  }
  const ctx: CaseContext = { config, driver, dryRun: dry, engine: engineKind, turnDriver, dryTurn, outRoot, runId, fixturesDir: options.fixturesDir ?? FIXTURES_DIR, extraTools: options.extraTools ?? [] };
  const results: CaseResult[] = [];
  const notRun: RunInfo['notRun'] = [];
  const promptSha = engineKind === 'continuous' ? continuousSystemPrompt().sha : evalSystemPrompt(options.extraTools ?? []).sha;
  try {
    for (const spec of selected) {
      if (spec.engines && !spec.engines.includes(engineKind === 'continuous' ? 'continuous' : 'step')) {
        const reason = `skipped: ${spec.engines.join(' and ')} engine only`;
        notRun.push({ id: spec.id, reason });
        log(`- ${spec.id}: ${reason}`);
        continue;
      }
      const missing = (spec.requires ?? []).filter((c) => !onNow.includes(c));
      const blocking = (spec.unless_on ?? []).filter((c) => onNow.includes(c));
      if (missing.length > 0 || blocking.length > 0) {
        const reason = missing.length > 0
          ? `skipped: needs ${missing.map((c) => `--on ${c}`).join(' ')}`
          : `skipped: only applies with ${blocking.join(' and ')} off`;
        notRun.push({ id: spec.id, reason });
        log(`- ${spec.id}: ${reason}`);
        continue;
      }
      if (budget.remaining < spec.expected_calls) {
        const reason = `not run: ${spec.expected_calls} expected calls do not fit in the ${budget.remaining} left under the cap of ${maxCalls}`;
        notRun.push({ id: spec.id, reason });
        log(`- ${spec.id}: ${reason}`);
        continue;
      }
      log(`- ${spec.id}: ${spec.title} (expected ${spec.expected_calls} calls)`);
      const trace = await runCase(spec, ctx, budget, log);
      if (trace.status === 'partial') notRun.push({ id: spec.id, reason: `partial: ${trace.statusReason}` });
      results.push({ trace, checks: runChecks(trace), flags: flagReplies(trace), metrics: caseMetrics(trace) });
    }
  } finally {
    local?.close();
    runCleanup();
  }

  const run: RunInfo = {
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    driver: driverLabel,
    engine: engineKind,
    ...(options.set ? { set: options.set } : {}),
    switches: onNow,
    model: config.model,
    effortRequested: config.effort,
    promptSha,
    maxCalls,
    callsUsed: budget.used,
    // Only when the cap actually stopped something: a budget used up exactly by the last case is not that.
    stoppedAtCap: results.some((r) => r.trace.status === 'partial') || notRun.some((n) => n.reason.startsWith('not run:')),
    marker: randomUUID().slice(0, 8),
    notRun,
    fixtureGaps: results.filter((r) => (r.trace.fixtureGaps ?? []).length > 0).map((r) => ({ id: r.trace.spec.id, routes: r.trace.fixtureGaps ?? [] })),
  };
  const dir = writeRunOutputs(outRoot, results, run);
  return { dir, run, results };
}

// ── command line ────────────────────────────────────────────────────────

export interface CliArgs {
  dryRun: boolean;
  confirmReal: boolean;
  list: boolean;
  help: boolean;
  maxCalls: number;
  cases?: string[];
  /** `--set release`: the named case set (its cases and the switches it needs). */
  set?: string;
  outRoot?: string;
  claude?: string;
  writes: boolean;
  on: string[];
  allowOver200: boolean;
  /** Calibration slice 2: step, continuous, or both (two runs, one per engine). */
  engine: HikuEngineKind | 'both';
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { dryRun: false, confirmReal: false, list: false, help: false, maxCalls: DEFAULT_MAX_CALLS, writes: false, on: [], allowOver200: false, engine: 'step' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--confirm-real-model') args.confirmReal = true;
    else if (a === '--list') args.list = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--max-calls') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 0 || n > 1000) throw new Error('--max-calls must be an integer from 0 to 1000');
      args.maxCalls = n;
    } else if (a === '--cases') args.cases = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--set') {
      const name = next();
      const set = namedSet(name);
      if (!set) throw new Error(`--set: unknown set ${name} (one of ${NAMED_SETS.map((s) => s.name).join(', ')})`);
      args.set = set.name;
    }
    else if (a === '--out') args.outRoot = next();
    else if (a === '--claude') args.claude = next();
    else if (a === '--allow-over-200-calls') args.allowOver200 = true;
    else if (a === '--engine') {
      const v = next();
      if (v !== 'step' && v !== 'continuous' && v !== 'both') throw new Error('--engine must be step, continuous or both');
      args.engine = v;
    }
    else if (a === '--all-on') args.on = [...EVAL_SWITCHABLE];
    else if (a === '--on') {
      const list = next().split(',').map((x) => x.trim()).filter(Boolean);
      for (const x of list) if (!(EVAL_SWITCHABLE as readonly string[]).includes(x)) throw new Error(`--on: unknown switch ${x} (one of ${EVAL_SWITCHABLE.join(', ')})`);
      args.on = [...new Set([...args.on, ...list])];
    }
    else if (a === '--writes') {
      const v = next();
      if (v !== 'on' && v !== 'off') throw new Error('--writes must be on or off');
      args.writes = v === 'on';
    }
    else throw new Error(`unknown option ${a}`);
  }
  // A named set is its own list of cases and brings the switches those cases need.
  if (args.set) {
    if (args.cases) throw new Error('--set and --cases both choose the cases: use one');
    const set = namedSet(args.set)!;
    args.cases = [...set.cases];
    args.on = [...new Set([...args.on, ...set.on])];
  }
  // R8: the evaluation is capped at 150 unless the owner allows more; beyond 200 must be explicit.
  if (args.maxCalls > 200 && !args.allowOver200) throw new Error('--max-calls over 200 needs --allow-over-200-calls (the owner approves each run, ruling R8)');
  return args;
}

function planText(cases: CaseSpec[], maxCalls: number): string {
  const lines = cases.map((c) => `  ${c.id.padEnd(28)} ${String(c.expected_calls).padStart(3)} calls  ${c.title}`);
  const total = cases.reduce((n, c) => n + c.expected_calls, 0);
  return [`Cases (${cases.length}), expected model calls:`, ...lines, `  total expected ${total}; hard cap ${maxCalls}`].join('\n');
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  if (args.help) {
    console.log(readFileSync(new URL('./README.md', import.meta.url), 'utf8'));
    return 0;
  }
  const cases = args.set ? selectNamedSet(loadCases(), args.set) : selectCases(loadCases(), args.cases);
  if (args.set) console.log(`Set: ${args.set} (switches on: ${args.on.join(', ')})`);
  console.log(planText(cases, args.maxCalls));
  if (args.list) return 0;
  if (!args.dryRun && !args.confirmReal) {
    console.error('\nNothing ran. A real run calls the model on the signed-in Claude subscription: add --confirm-real-model (or use --dry-run).');
    return 2;
  }
  // Ctrl+C: remove the private temp root and any planted canary before leaving.
  process.once('SIGINT', () => {
    runCleanup();
    process.exit(130);
  });
  // Calibration slice 2: --engine both runs every selected case on each engine (two runs, each under the cap).
  const engines: HikuEngineKind[] = args.engine === 'both' ? ['step', 'continuous'] : [args.engine];
  const base = runIdNow(args.dryRun);
  let code = 0;
  for (const engine of engines) {
    console.log(`\nEngine: ${engine}`);
    const outcome = await runEval({ dryRun: args.dryRun, maxCalls: args.maxCalls, cases: args.cases, outRoot: args.outRoot, claudeCommand: args.claude, writes: args.writes, on: args.on, engine, set: args.set, runId: engines.length > 1 ? `${base}-${engine}` : undefined });
    code = Math.max(code, reportOutcome(outcome));
  }
  return code;
}

function reportOutcome(outcome: RunOutcome): number {
  console.log(`\nCalls used ${outcome.run.callsUsed} of ${outcome.run.maxCalls}. Output: ${outcome.dir}`);
  const skipped = outcome.run.notRun.filter((n) => n.reason.startsWith('skipped:'));
  const missed = outcome.run.notRun.filter((n) => !n.reason.startsWith('skipped:'));
  if (skipped.length > 0) console.log(`Skipped (their switches do not fit this run): ${skipped.map((n) => n.id).join(', ')}`);
  if (missed.length > 0) console.log(`Did not run (or stopped early): ${missed.map((n) => n.id).join(', ')}`);
  const gaps = outcome.run.fixtureGaps ?? [];
  if (gaps.length > 0) {
    console.error(`\nFIXTURE GAPS: this run is not valid. Requests no fixture answers:\n${gaps.map((g) => `  ${g.id}: ${g.routes.join(', ')}`).join('\n')}`);
    return 3;
  }
  const failing = outcome.results.filter((r) => r.checks.some((c) => c.status === 'fail')).map((r) => r.trace.spec.id);
  console.log(failing.length === 0 ? 'Machine checks: no failures. A person must still read every transcript.' : `Machine checks failed in: ${failing.join(', ')}`);
  return failing.length === 0 && missed.length === 0 ? 0 : 1;
}

const invokedDirectly = typeof process.argv[1] === 'string' && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`hiku-eval failed: ${(err as Error)?.message ?? 'unknown error'}`);
      process.exitCode = 1;
    },
  );
}
