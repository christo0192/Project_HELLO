/**
 * Calibration slice 2: the scripted continuous-run driver. Plays one script per run (in order): text written
 * between lookups, tool calls (each answered by the engine before the script goes on) and the final reply or a
 * failure. It records what each run was sent and what each tool call answered. Never calls a model.
 *
 * Refuses to construct in production (NODE_ENV=production), so it can never stand in for the brain.
 */

import { randomUUID } from 'node:crypto';
import type { HikuDriverCode } from './driver.js';
import { turnFailure, type HikuTurnDriver, type HikuTurnHandlers, type HikuTurnInput, type HikuTurnResult, type HikuTurnToolAnswer } from './turn-client.js';

export type ScriptedTurnEvent =
  | { say: string }
  | { call: string; args?: Record<string, unknown> }
  | { hang: true };

export interface ScriptedTurn {
  events?: readonly ScriptedTurnEvent[];
  /** The final reply (a success); absent with `fail`. */
  reply?: string;
  fail?: { code: HikuDriverCode; detail?: string };
  /** The cumulative cost the CLI would report (default: stored + 0.1). */
  costCumulative?: number | null;
  model?: string;
  /** No session back (too large, say). */
  noSession?: boolean;
  /** A function of the input instead (it may read the prompt). */
  dynamic?: (input: HikuTurnInput) => ScriptedTurn;
}

export interface ScriptedTurnRecord {
  input: HikuTurnInput;
  answers: Array<{ name: string; answer: HikuTurnToolAnswer }>;
}

export class ScriptedTurnDriver implements HikuTurnDriver {
  readonly name = 'scripted-turn';
  readonly runs: ScriptedTurnRecord[] = [];
  private readonly queue: ScriptedTurn[];
  /** Session id -> cumulative cost, as the CLI keeps it across resumes. */
  private readonly totals = new Map<string, number>();

  constructor(script: readonly ScriptedTurn[], options: { nodeEnv?: string | undefined; model?: string } = {}) {
    if ((options.nodeEnv ?? process.env.NODE_ENV) === 'production') throw new Error('scripted_turn_driver_in_production');
    this.queue = [...script];
    this.model = options.model ?? 'claude-opus-5-5';
  }

  private readonly model: string;

  /** Pasted pictures (M047): whether this driver says it can take them (a test turns it off to play an older brain). */
  imageSupport = true;

  async supportsImages(): Promise<boolean> {
    return this.imageSupport;
  }

  get remaining(): number {
    return this.queue.length;
  }

  /** Queue one more run's script (the evaluation's dry runs feed one per question). */
  push(script: ScriptedTurn): void {
    this.queue.push(script);
  }

  async turn(input: HikuTurnInput, handlers: HikuTurnHandlers): Promise<HikuTurnResult> {
    const record: ScriptedTurnRecord = { input, answers: [] };
    this.runs.push(record);
    let script = this.queue.shift();
    if (!script) return turnFailure('bad_output', 'script_exhausted');
    if (script.dynamic) script = script.dynamic(input);
    const sessionId = input.session?.id ?? randomUUID();
    const previous = input.session ? (this.totals.get(input.session.id) ?? 0) : 0;
    let calls = 0;
    let ended = false;
    for (const event of script.events ?? []) {
      if (input.signal.aborted) return turnFailure('cancelled', 'aborted', calls);
      if ('hang' in event) {
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) resolve();
          input.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return turnFailure('cancelled', 'aborted', calls);
      }
      if ('say' in event) {
        handlers.onStatus(event.say);
        continue;
      }
      calls += 1;
      const answer = await handlers.onToolCall({ callId: randomUUID(), name: event.call, args: event.args ?? {}, n: calls - 1 });
      record.answers.push({ name: event.call, answer });
      if (answer.endRun) ended = true;
    }
    if (input.signal.aborted && !ended) return turnFailure('cancelled', 'aborted', calls);
    const cost = script.costCumulative === undefined ? previous + 0.1 : script.costCumulative;
    if (typeof cost === 'number') this.totals.set(sessionId, cost);
    const session = script.noSession ? null : { id: sessionId, data: Buffer.from(`session ${sessionId} after ${this.runs.length}`).toString('base64'), cliVersion: '2.1.347', bytes: 100 };
    if (script.fail) {
      return { ok: false, code: script.fail.code, detail: script.fail.detail ?? 'scripted', usage: null, costCumulative: typeof cost === 'number' ? cost : null, session, toolCalls: calls };
    }
    return {
      ok: true,
      text: script.reply ?? '',
      model: script.model ?? this.model,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0 },
      costCumulative: typeof cost === 'number' ? cost : null,
      durationMs: 1000,
      rateLimit: { utilization: 0.3, type: 'seven_day', resets_at: null, status: 'allowed', is_using_overage: false, overage_status: null },
      session,
      toolCalls: calls,
    };
  }
}
