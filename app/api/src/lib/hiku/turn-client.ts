/**
 * Ask Hiku continuous runs (calibration slice 2): the API side of POST /v1/turn on the brain.
 *
 * One CLI run answers one question. The brain streams NDJSON events; each `tool_call` is run here (through
 * the same registry, checks and recorder as the step engine, by the handler the engine passes in) and its
 * text goes back by POST /v1/turn/:run_id/tool-result, pinned to the machine that runs it
 * (`fly-force-instance-id`) and carrying the run's own token. A 409 `not_here` is tried once more, then
 * the run ends. The caller's signal cancels the run (POST .../cancel, then the stream is closed).
 *
 * Tool names: the registry's `a.b` is `a__b` over MCP (the CLI shows it to the model as `mcp__hiku__a__b`).
 * No registry name contains `__`, so the mapping is one to one (a test holds that).
 * `ask_user` is the one tool that is not in the registry: the model asks the user (the choices card), and
 * the run ends there.
 *
 * Nothing here logs, and no prompt, tool data, model text, token or secret goes into a detail.
 */

import { z } from 'zod';
import { HIKU_CHOICES_INPUT } from './choices.js';
import {
  isHikuDriverCode,
  isValidRequestId,
  type HikuDriverCode,
  type HikuRateLimit,
  type HikuStepUsage,
} from './driver.js';
import type { HikuToolDefinition } from './tools/registry.js';

// ── the MCP catalogue ───────────────────────────────────────────────────

export const HIKU_ASK_USER_TOOL = 'ask_user';
const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface HikuMcpTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export function toMcpName(name: string): string {
  return name.replace(/\./g, '__');
}

export function fromMcpName(name: string): string {
  return name.replace(/__/g, '.');
}

function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  try {
    const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
    delete json.$schema;
    return json.type === 'object' ? json : { type: 'object', properties: {} };
  } catch {
    return { type: 'object', properties: {} };
  }
}

const ASK_USER_DESCRIPTION = 'Ask the user to choose before you go on, when the question could mean more than one thing '
  + 'and the answer changes what you look up (which job, which time range, whose candidates). One to three questions, '
  + 'two to four options each; "Something else" is added for you. The run ends here: the user\'s answer arrives as '
  + 'the next message. Never use it for a confirmation of a live action (that is the Confirm card) or when one '
  + 'reading is clearly meant.';

/** The catalogue sent with a run: the given registry tools (as MCP names) and ask_user. */
export function buildMcpCatalogue(defs: readonly HikuToolDefinition[]): HikuMcpTool[] {
  const tools: HikuMcpTool[] = [];
  for (const def of defs) {
    const name = toMcpName(def.name);
    if (!MCP_NAME.test(name) || def.name.includes('__')) throw new Error(`hiku_mcp_name_invalid:${def.name}`);
    tools.push({ name, description: `(${def.class}) ${def.description.trim()}`.slice(0, 8000), input_schema: jsonSchemaOf(def.input) });
  }
  tools.push({ name: HIKU_ASK_USER_TOOL, description: ASK_USER_DESCRIPTION, input_schema: jsonSchemaOf(HIKU_CHOICES_INPUT) });
  return tools;
}

// ── the driver interface (the engine's side) ────────────────────────────

export interface HikuTurnSession {
  id: string;
  /** gzip, base64 (absent when the brain found it too large). */
  data: string | null;
  cliVersion: string | null;
  bytes: number;
}

/** One picture handed to the model as a native image block (M047 pasted pictures). The bytes are never logged. */
export interface HikuTurnImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  /** base64, no prefix. */
  data: string;
}

export interface HikuTurnInput {
  requestId: string;
  system: string;
  prompt: string;
  /**
   * Pictures of this question, in the order the user attached them (before the text, in the model's message).
   * Sent only to a brain that advertises them (`supportsImages`); absent or empty: the request is what it always was.
   */
  images?: readonly HikuTurnImage[];
  tools: readonly HikuMcpTool[];
  session: { id: string; data: string } | null;
  maxUsd: number;
  timeoutMs: number;
  effort?: string;
  signal: AbortSignal;
}

export interface HikuTurnToolCall {
  callId: string;
  /** The MCP name as the model called it (`agents__list`, `ask_user`). */
  name: string;
  args: Record<string, unknown>;
  /** 0-based call number in this run. */
  n: number;
}

export interface HikuTurnToolAnswer {
  text: string;
  isError: boolean;
  /** The run ends after this answer: a live proposal (Confirm card) or ask_user. */
  endRun: boolean;
}

export interface HikuTurnHandlers {
  onStatus(text: string): void;
  onRateLimit(rateLimit: HikuRateLimit): void;
  onToolCall(call: HikuTurnToolCall): Promise<HikuTurnToolAnswer>;
  /** The brain restarted or resumed the run after a stall (decision 9). */
  onRetry?(reason: string): void;
}

export interface HikuTurnSuccess {
  ok: true;
  text: string;
  model: string;
  usage: HikuStepUsage;
  /** The session's cost so far (the CLI reports it cumulative): bill the difference from the stored one. */
  costCumulative: number | null;
  durationMs: number;
  rateLimit: HikuRateLimit | null;
  session: HikuTurnSession | null;
  toolCalls: number;
}

export interface HikuTurnFailure {
  ok: false;
  code: HikuDriverCode;
  detail: string;
  usage: HikuStepUsage | null;
  costCumulative: number | null;
  session: HikuTurnSession | null;
  toolCalls: number;
}

export type HikuTurnResult = HikuTurnSuccess | HikuTurnFailure;

export interface HikuTurnDriver {
  readonly name: string;
  turn(input: HikuTurnInput, handlers: HikuTurnHandlers): Promise<HikuTurnResult>;
  /**
   * Whether this driver can pass pictures to the model right now. Absent or false: the engine sends none and tells
   * the user in one plain sentence. The brain client asks the brain's health (a new API in front of an older brain
   * must not send a field the older brain refuses).
   */
  supportsImages?(signal?: AbortSignal): Promise<boolean>;
}

export function turnFailure(code: HikuDriverCode, detail: string, toolCalls = 0, session: HikuTurnSession | null = null): HikuTurnFailure {
  return { ok: false, code, detail: detail.slice(0, 200), usage: null, costCumulative: null, session, toolCalls };
}

// ── parsing the stream ──────────────────────────────────────────────────

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function str(v: unknown, max = 200): string | null {
  return typeof v === 'string' && v.length <= max ? v : null;
}

export function readTurnUsage(v: unknown): HikuStepUsage | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const n = (x: unknown) => { const p = num(x); return p !== null && p >= 0 ? Math.floor(p) : 0; };
  return {
    input_tokens: n(o.input_tokens),
    output_tokens: n(o.output_tokens),
    cache_read_input_tokens: n(o.cache_read_input_tokens),
    cache_creation_input_tokens: n(o.cache_creation_input_tokens),
    thinking_tokens: n(o.thinking_tokens),
  };
}

export function readTurnRateLimit(v: unknown): HikuRateLimit | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return {
    utilization: num(o.utilization),
    type: str(o.type, 64),
    resets_at: str(o.resets_at, 64),
    status: str(o.status, 64),
    is_using_overage: typeof o.is_using_overage === 'boolean' ? o.is_using_overage : null,
    overage_status: str(o.overage_status, 64),
  };
}

function readSession(v: unknown): HikuTurnSession | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const id = str(o.id, 64);
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return null;
  return { id, data: typeof o.data === 'string' && o.data.length > 0 ? o.data : null, cliVersion: str(o.cli_version, 32), bytes: Math.max(0, Math.floor(num(o.bytes) ?? 0)) };
}

/** One NDJSON line of the brain's turn stream, checked. Exported for tests. */
export type HikuTurnEvent =
  | { type: 'started'; runId: string; machineId: string; runToken: string }
  | { type: 'heartbeat' }
  | { type: 'status'; text: string }
  | { type: 'rate_limit'; rateLimit: HikuRateLimit }
  | { type: 'retry'; reason: string }
  | { type: 'tool_call'; call: HikuTurnToolCall }
  | { type: 'done'; result: Omit<HikuTurnSuccess, 'toolCalls'> }
  | { type: 'error'; code: HikuDriverCode; detail: string; usage: HikuStepUsage | null; costCumulative: number | null; session: HikuTurnSession | null }
  | { type: 'ignored' }
  | { type: 'bad' };

export function parseTurnEvent(line: string): HikuTurnEvent {
  let e: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { type: 'bad' };
    e = parsed as Record<string, unknown>;
  } catch {
    return { type: 'bad' };
  }
  switch (e.type) {
    case 'started': {
      const runId = str(e.run_id, 64);
      const machineId = str(e.machine_id, 64);
      const runToken = str(e.run_token, 128);
      if (!runId || !/^[A-Za-z0-9_-]{8,64}$/.test(runId) || !machineId || !/^[A-Za-z0-9_-]{1,64}$/.test(machineId) || !runToken) return { type: 'bad' };
      return { type: 'started', runId, machineId, runToken };
    }
    case 'heartbeat':
      return { type: 'heartbeat' };
    case 'status':
      return typeof e.text === 'string' ? { type: 'status', text: e.text.slice(0, 4000) } : { type: 'bad' };
    case 'rate_limit': {
      const rl = readTurnRateLimit(e.rate_limit);
      return rl ? { type: 'rate_limit', rateLimit: rl } : { type: 'bad' };
    }
    case 'retry':
      // Only the brain's own reasons pass (they reach a log); anything else is `other`.
      return { type: 'retry', reason: e.reason === 'stall_before_output' || e.reason === 'stall_after_tool' ? e.reason : 'other' };
    case 'tool_call': {
      const callId = str(e.call_id, 64);
      const name = str(e.name, 64);
      const n = num(e.n);
      const args = e.args && typeof e.args === 'object' && !Array.isArray(e.args) ? (e.args as Record<string, unknown>) : null;
      if (!callId || !name || n === null || n < 0 || !args) return { type: 'bad' };
      return { type: 'tool_call', call: { callId, name, args, n: Math.floor(n) } };
    }
    case 'done': {
      const model = str(e.model_reported, 100);
      const usage = readTurnUsage(e.usage);
      if (typeof e.text !== 'string' || !model || !usage) return { type: 'bad' };
      const cost = num(e.cost_cumulative);
      return {
        type: 'done',
        result: {
          ok: true,
          text: e.text,
          model,
          usage,
          costCumulative: cost !== null && cost >= 0 ? cost : null,
          durationMs: Math.max(0, Math.floor(num(e.duration_ms) ?? 0)),
          rateLimit: readTurnRateLimit(e.rate_limit),
          session: readSession(e.session),
        },
      };
    }
    case 'error': {
      const cost = num(e.cost_cumulative) ?? num(e.cost_usd);
      return {
        type: 'error',
        code: isHikuDriverCode(e.code) ? e.code : 'bad_output',
        detail: isHikuDriverCode(e.code) ? (str(e.detail, 200) ?? '') : 'brain_unknown_code',
        usage: readTurnUsage(e.usage),
        costCumulative: cost !== null && cost >= 0 ? cost : null,
        session: readSession(e.session),
      };
    }
    default:
      return { type: 'ignored' };
  }
}

// ── the HTTP client ─────────────────────────────────────────────────────

export interface BrainTurnClientOptions {
  url: string;
  secret: string;
  /** No line at all (heartbeats come every 10 s) for this long: the stream is dead. */
  silenceMs?: number;
  /** Review finding 5: before the first line (a cold start, the brain's slot wait) this long is allowed. */
  firstLineMs?: number;
  fetchImpl?: typeof fetch;
  /** How long a health reading is trusted: a yes for this long, a no for a fifth of it. */
  capabilityTtlMs?: number;
  now?: () => number;
}

/** The largest single NDJSON line read (a done event carries the session, at most 4 MiB gzip in base64). */
export const TURN_MAX_LINE_BYTES = 8 * 1024 * 1024;
const NOT_HERE_RETRY_MS = 500;

export class BrainTurnClient implements HikuTurnDriver {
  readonly name = 'brain-turn';
  private readonly url: string;
  private readonly secret: string;
  private readonly silenceMs: number;
  private readonly firstLineMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly capabilityTtlMs: number;
  private readonly now: () => number;
  private imageCapability: { value: boolean; until: number } | null = null;

  constructor(options: BrainTurnClientOptions) {
    const url = new URL(options.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('brain_url_invalid');
    if (typeof options.secret !== 'string' || options.secret.length < 32) throw new Error('brain_secret_invalid');
    this.url = url.origin;
    this.secret = options.secret;
    this.silenceMs = options.silenceMs ?? 35_000;
    this.firstLineMs = options.firstLineMs ?? 60_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.capabilityTtlMs = options.capabilityTtlMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * M047 pasted pictures: true only when the brain's own health says its turn route is on and it takes pictures
   * (`capabilities.turn_images`). An older brain has no such field; an unreachable one answers no. Cached briefly.
   */
  async supportsImages(signal?: AbortSignal): Promise<boolean> {
    const held = this.imageCapability;
    if (held && held.until > this.now()) return held.value;
    let value = false;
    try {
      const response = await this.fetchImpl(`${this.url}/v1/health`, {
        headers: { authorization: `Bearer ${this.secret}`, accept: 'application/json' },
        signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
        redirect: 'error',
      });
      if (response.status === 200) {
        const body = JSON.parse((await response.text()).slice(0, 64 * 1024)) as { turn_enabled?: unknown; capabilities?: { turn_images?: unknown } } | null;
        value = body?.turn_enabled === true && body.capabilities?.turn_images === true;
      }
    } catch {
      value = false;
    }
    this.imageCapability = { value, until: this.now() + (value ? this.capabilityTtlMs : Math.floor(this.capabilityTtlMs / 5)) };
    return value;
  }

  async turn(input: HikuTurnInput, handlers: HikuTurnHandlers): Promise<HikuTurnResult> {
    if (input.signal.aborted) return turnFailure('cancelled', 'aborted_before_send');
    if (!isValidRequestId(input.requestId)) return turnFailure('bad_output', 'request_id_invalid');
    const controller = new AbortController();
    let why: 'timeout' | 'silence' | 'cancelled' | null = null;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const stop = (reason: 'timeout' | 'silence' | 'cancelled') => {
      why ??= reason;
      controller.abort();
      // A stream that does not end on the abort (any body, not only fetch's) ends here.
      void activeReader?.cancel().catch(() => undefined);
    };
    const wall = setTimeout(() => stop('timeout'), input.timeoutMs + 30_000);
    let silence = setTimeout(() => stop('silence'), Math.max(this.firstLineMs, this.silenceMs));
    let run: { runId: string; machineId: string; runToken: string } | null = null;
    let toolCalls = 0;
    const onAbort = () => {
      if (run) void this.post(run, 'cancel', {}).catch(() => undefined);
      stop('cancelled');
    };
    input.signal.addEventListener('abort', onAbort, { once: true });
    const failed = (code: HikuDriverCode, detail: string) => turnFailure(code, detail, toolCalls);
    const transport = () => (why === 'cancelled' || input.signal.aborted ? failed('cancelled', 'aborted')
      : why === 'timeout' ? failed('timeout', 'client_timeout')
        : why === 'silence' ? failed('timeout', 'stream_silent')
          : failed('spawn_failed', 'brain_connection'));
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.url}/v1/turn`, {
          method: 'POST',
          // The header tells the brain this request may be large (pictures): without it the brain holds the body to its small cap.
          headers: { authorization: `Bearer ${this.secret}`, 'content-type': 'application/json', accept: 'application/x-ndjson', ...(input.images && input.images.length > 0 ? { 'x-hiku-images': '1' } : {}) },
          body: JSON.stringify({
            request_id: input.requestId,
            system_prompt: input.system,
            prompt: input.prompt,
            tools: input.tools,
            session: input.session,
            max_usd: input.maxUsd,
            timeout_ms: input.timeoutMs,
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.images && input.images.length > 0 ? { images: input.images.map((i) => ({ media_type: i.mediaType, data: i.data })) } : {}),
          }),
          signal: controller.signal,
          redirect: 'error',
        });
      } catch {
        return transport();
      }
      if (response.status !== 200) {
        const body = await response.text().catch(() => '');
        let code: unknown;
        try { code = (JSON.parse(body) as { code?: unknown }).code; } catch { code = undefined; }
        if (response.status === 503 && code === 'busy') return failed('busy', 'brain_busy');
        if (response.status === 503) return failed('spawn_failed', code === 'disabled' ? 'brain_turn_disabled' : 'brain_unavailable');
        // A brain older than the picture field refuses it by name: the next question reads the health again first.
        if (response.status === 400 && input.images && input.images.length > 0) this.imageCapability = null;
        if (response.status === 401) return failed('spawn_failed', 'brain_unauthorized');
        return failed(response.status === 400 ? 'bad_output' : 'spawn_failed', `brain_status:${response.status}`);
      }
      if (!response.body) return failed('bad_output', 'brain_no_stream');
      const reader = response.body.getReader();
      activeReader = reader;
      if (why) return transport();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          return transport();
        }
        if (why) return transport();
        if (chunk.done) return failed('bad_output', 'stream_ended_without_result');
        clearTimeout(silence);
        silence = setTimeout(() => stop('silence'), this.silenceMs);
        buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.length > TURN_MAX_LINE_BYTES) {
          await reader.cancel().catch(() => undefined);
          return failed('bad_output', 'stream_line_too_long');
        }
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.trim() === '') continue;
          const event = parseTurnEvent(line);
          switch (event.type) {
            case 'started':
              if (run) return failed('bad_output', 'started_twice');
              run = event;
              break;
            case 'status':
              handlers.onStatus(event.text);
              break;
            case 'rate_limit':
              handlers.onRateLimit(event.rateLimit);
              break;
            case 'retry':
              handlers.onRetry?.(event.reason);
              break;
            case 'tool_call': {
              if (!run) return failed('bad_output', 'tool_call_before_started');
              toolCalls += 1;
              // The stream is not read while the tool runs, so its heartbeats cannot be seen: the silence limit
              // is paused for the tool (the wall timer and the caller's cancel still end the run) and starts
              // again once the result is delivered. A tool slower than the limit used to end the run as lost.
              clearTimeout(silence);
              const answer = await handlers.onToolCall(event.call);
              const delivered = await this.deliver(run, event.call.callId, answer);
              if (!delivered) {
                await this.post(run, 'cancel', {}).catch(() => undefined);
                return failed('spawn_failed', 'tool_result_not_delivered');
              }
              if (why) return transport();
              silence = setTimeout(() => stop('silence'), this.silenceMs);
              break;
            }
            case 'done':
              return { ...event.result, toolCalls };
            case 'error':
              return { ok: false, code: event.code, detail: event.detail, usage: event.usage, costCumulative: event.costCumulative, session: event.session, toolCalls };
            case 'bad':
              return failed('bad_output', 'stream_event_invalid');
            default:
              break;
          }
        }
      }
    } finally {
      clearTimeout(wall);
      clearTimeout(silence);
      input.signal.removeEventListener('abort', onAbort);
      controller.abort();
    }
  }

  /** The tool result to the machine running the run; a 409 not_here is tried once more. */
  private async deliver(run: { runId: string; machineId: string; runToken: string }, callId: string, answer: HikuTurnToolAnswer): Promise<boolean> {
    const body = { call_id: callId, text: answer.text, is_error: answer.isError, end_run: answer.endRun };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const status = await this.post(run, 'tool-result', body).catch(() => 0);
      if (status === 200) return true;
      if (status !== 409 && status !== 0) return false;
      await new Promise((r) => setTimeout(r, NOT_HERE_RETRY_MS));
    }
    return false;
  }

  private async post(run: { runId: string; machineId: string; runToken: string }, action: 'tool-result' | 'cancel', body: Record<string, unknown>): Promise<number> {
    const response = await this.fetchImpl(`${this.url}/v1/turn/${run.runId}/${action}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.secret}`,
        'content-type': 'application/json',
        'fly-force-instance-id': run.machineId,
      },
      body: JSON.stringify({ ...body, run_token: run.runToken }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    await response.text().catch(() => '');
    return response.status;
  }
}
