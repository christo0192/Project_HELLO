/**
 * Ask Hiku: the scripted driver (design 3.1 and section 10). Replays queued outcomes in order and
 * records exactly what it was sent. Used by every engine test and fixture; never calls a model.
 *
 * Refuses to construct in production (NODE_ENV=production), so it can never stand in for the brain.
 */

import {
  driverFailure,
  driverRefusal,
  type HikuDriverCode,
  type HikuModelDriver,
  type HikuStepInput,
  type HikuStepResult,
  type HikuStepSuccess,
} from './driver.js';

export interface ScriptedCall {
  system: string;
  transcript: string;
  requestId: string;
  /** Whether the call's signal was aborted by the time the outcome was produced. */
  aborted: boolean;
}

/**
 * One scripted outcome: a reply text (becomes a success), a full result, a function of the input,
 * or any of those after a delay (honouring abort: an aborted delay answers `cancelled`).
 */
export type ScriptedOutcome =
  | string
  | HikuStepResult
  | ((input: HikuStepInput, index: number) => HikuStepResult | string | Promise<HikuStepResult | string>)
  | { delayMs: number; then: ScriptedOutcome }
  | { hang: true };

export interface ScriptedDriverOptions {
  model?: string;
  costUsd?: number;
  nodeEnv?: string | undefined;
}

/** A successful step result around `text`, with the usage fields filled in. */
export function scriptedSuccess(text: string, overrides: Partial<HikuStepSuccess> = {}): HikuStepSuccess {
  return {
    ok: true,
    text,
    model_reported: 'claude-opus-5-6',
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0 },
    cost_usd: 0.02,
    duration_ms: 1000,
    rate_limit: null,
    safety_stops: 0,
    effort_requested: 'medium',
    credential_expires_at: null,
    ...overrides,
  };
}

export function scriptedFailure(code: HikuDriverCode, detail = 'scripted'): HikuStepResult {
  return driverFailure(code, detail);
}

/** R49: a step the model platform refused, as the brain reports it (cost null: none reported). */
export function scriptedRefusal(costUsd: number | null = 0.036): HikuStepResult {
  return driverRefusal({ input_tokens: 3000, output_tokens: 120, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, thinking_tokens: 0 }, costUsd);
}

function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class ScriptedDriver implements HikuModelDriver {
  readonly name = 'scripted';
  readonly calls: ScriptedCall[] = [];
  private readonly queue: ScriptedOutcome[];
  private readonly model: string;
  private readonly costUsd: number;

  constructor(outcomes: ScriptedOutcome[] = [], options: ScriptedDriverOptions = {}) {
    const nodeEnv = 'nodeEnv' in options ? options.nodeEnv : process.env.NODE_ENV;
    if (nodeEnv === 'production') throw new Error('scripted_driver_refused_in_production');
    this.queue = [...outcomes];
    this.model = options.model ?? 'claude-opus-5-6';
    this.costUsd = options.costUsd ?? 0.02;
  }

  /** Queue more outcomes (for multi-turn tests). */
  push(...outcomes: ScriptedOutcome[]): void {
    this.queue.push(...outcomes);
  }

  get remaining(): number {
    return this.queue.length;
  }

  async step(input: HikuStepInput): Promise<HikuStepResult> {
    const index = this.calls.length;
    const call: ScriptedCall = { system: input.system, transcript: input.transcript, requestId: input.requestId, aborted: false };
    this.calls.push(call);
    const next = this.queue.shift();
    const result = next === undefined ? driverFailure('bad_output', 'script_exhausted') : await this.resolve(next, input, index);
    call.aborted = input.signal.aborted;
    return result;
  }

  private async resolve(outcome: ScriptedOutcome, input: HikuStepInput, index: number): Promise<HikuStepResult> {
    if (input.signal.aborted) return driverFailure('cancelled', 'aborted');
    if (typeof outcome === 'string') return scriptedSuccess(outcome, { model_reported: this.model, cost_usd: this.costUsd });
    if (typeof outcome === 'function') return this.resolve(await outcome(input, index), input, index);
    if ('hang' in outcome) {
      await delay(10 * 60 * 1000, input.signal);
      return driverFailure('cancelled', 'aborted');
    }
    if ('delayMs' in outcome) {
      const finished = await delay(outcome.delayMs, input.signal);
      if (!finished) return driverFailure('cancelled', 'aborted');
      return this.resolve(outcome.then, input, index);
    }
    return outcome;
  }
}
