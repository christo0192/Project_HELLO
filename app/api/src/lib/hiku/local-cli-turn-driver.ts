/**
 * Calibration slice 2: the local continuous-run driver. DEVELOPMENT AND EVALUATION ONLY, like
 * local-cli-driver.ts: it runs the `claude` CLI signed in on this machine so the offline evaluation can drive
 * the continuous engine with the real model. Nothing the server runs imports this file.
 *
 * It does not re-implement the brain's POST /v1/turn: it loads the brain's own run manager
 * (app/hiku-brain/src/turn.mjs) and runner, and calls `runTurn` in process, so the argv, the MCP forwarder,
 * isolation v2, the stall retry and the classification are the brain's. The NDJSON events it emits are read
 * by the same parser as the HTTP client's (`parseTurnEvent`); tool results go back through `deliver`, as the
 * HTTP client's POST does. The local differences are the ones local-cli-driver.ts states: the allowlisted
 * child environment (the signed-in login, nothing an outer session exports), and the CLI's own config folder
 * (the user profile's `.claude`), where it keeps session files: one private working directory per driver, so
 * this driver's sessions sit in their own `projects/<dir>` folder, removed by close().
 *
 * One continuous run takes one call from the caller's HikuCallBudget (R8), whatever it does inside.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { assertLocalCliAllowed, buildLocalChildEnv, EVAL_CALL_CAP_DETAIL, HikuCallBudget, loadBrainRunner, type BrainRunnerModule, type LocalEnv } from './local-cli-driver.js';
import { parseTurnEvent, turnFailure, type HikuTurnDriver, type HikuTurnHandlers, type HikuTurnInput, type HikuTurnResult } from './turn-client.js';

/** The brain's run manager module, as far as this driver uses it. */
export interface BrainTurnModule {
  checkTurnBody(body: unknown): { value?: unknown; error?: string };
  createTurnManager(options: { config: unknown; runner: unknown; cliVersion: string; log?: (event: string, fields: unknown) => void }): {
    runTurn(input: unknown, emit: (event: Record<string, unknown>) => void, signal: AbortSignal): Promise<void>;
    deliver(runId: string, token: string, body: Record<string, unknown>): number;
    cancel(runId: string, token: string): number;
  };
}

export const BRAIN_TURN_URL = new URL('../../../../hiku-brain/src/turn.mjs', import.meta.url);

export interface LocalCliTurnDriverOptions {
  budget: HikuCallBudget;
  command?: string;
  prefixArgs?: string[];
  env?: LocalEnv;
  model?: string;
  effort?: string;
  /** The CLI's config folder (where it keeps sessions); default the profile's `.claude`. */
  configDir?: string;
  tmpParent?: string;
  maxMs?: number;
  stallMs?: number;
  /** Test seams. */
  runnerModule?: BrainRunnerModule;
  turnModule?: BrainTurnModule;
  cliVersion?: string;
}

export class LocalCliTurnDriver implements HikuTurnDriver {
  readonly name = 'local-cli-turn';
  private readonly options: LocalCliTurnDriverOptions;
  private readonly childEnv: Record<string, string>;
  private root: string | null = null;
  private workDir: string | null = null;
  private manager: ReturnType<BrainTurnModule['createTurnManager']> | null = null;
  private turnModule: BrainTurnModule | null;

  constructor(options: LocalCliTurnDriverOptions) {
    const env = options.env ?? process.env;
    assertLocalCliAllowed(env);
    if (!(options.budget instanceof HikuCallBudget)) throw new Error('local_cli_driver_needs_a_call_budget');
    this.options = options;
    this.childEnv = buildLocalChildEnv(env);
    this.turnModule = options.turnModule ?? null;
  }

  private configDir(): string {
    return this.options.configDir ?? path.join(this.childEnv.USERPROFILE ?? this.childEnv.HOME ?? homedir(), '.claude');
  }

  /** Where the CLI keeps this driver's sessions (its project folder for the private working directory). */
  sessionsFolder(): string | null {
    return this.workDir ? path.join(this.configDir(), 'projects', this.workDir.replace(/[^A-Za-z0-9]/g, '-')) : null;
  }

  private async ensureManager(): Promise<ReturnType<BrainTurnModule['createTurnManager']>> {
    if (this.manager) return this.manager;
    this.root = mkdtempSync(path.join(this.options.tmpParent ?? tmpdir(), 'hiku-eval-turn-'));
    this.workDir = path.join(this.root, 'cwd');
    mkdirSync(this.workDir);
    const tmpDir = path.join(this.root, 'tmp');
    mkdirSync(tmpDir);
    const runnerModule = this.options.runnerModule ?? (await loadBrainRunner());
    this.turnModule ??= (await import(/* @vite-ignore */ BRAIN_TURN_URL.href)) as BrainTurnModule;
    const config = {
      model: this.options.model ?? 'claude-opus-5-5',
      effort: this.options.effort ?? 'medium',
      stepMaxUsd: '0.50',
      concurrency: 1,
      queueWaitMs: 0,
      stepTimeoutMs: 115_000,
      oauthToken: '',
      paths: { home: this.workDir, configDir: this.configDir(), workDir: this.workDir, tmpDir },
      // shared: the profile's config folder (the local login lives there); each session's file and folder go after its run.
      turn: { enabled: true, maxMs: this.options.maxMs ?? 600_000, stallMs: this.options.stallMs ?? 45_000, configDir: 'shared', maxBodyBytes: 8 * 1024 * 1024, machineId: 'local' },
    };
    const childEnv = this.childEnv;
    const runner = runnerModule.createRunner({
      config: config as never,
      command: this.options.command ?? 'claude',
      prefixArgs: this.options.prefixArgs ?? [],
      spawnImpl: (command, args, spawnOptions) => spawn(command, [...args], { ...spawnOptions, env: { ...childEnv } }),
    }) as unknown as { cliVersion?: () => Promise<string | null> };
    const version = this.options.cliVersion ?? (await runner.cliVersion?.()) ?? '0.0.0';
    this.manager = this.turnModule.createTurnManager({ config, runner, cliVersion: version });
    return this.manager;
  }

  /** The brain's run manager takes pictures (the same code the real brain runs), so this driver does too. */
  async supportsImages(): Promise<boolean> {
    return true;
  }

  async turn(input: HikuTurnInput, handlers: HikuTurnHandlers): Promise<HikuTurnResult> {
    if (input.signal.aborted) return turnFailure('cancelled', 'aborted_before_send');
    if (!this.options.budget.take()) return turnFailure('busy', EVAL_CALL_CAP_DETAIL);
    let manager: ReturnType<BrainTurnModule['createTurnManager']>;
    try {
      manager = await this.ensureManager();
    } catch {
      return turnFailure('spawn_failed', 'brain_turn_not_loaded');
    }
    const checked = (this.turnModule as BrainTurnModule).checkTurnBody({
      request_id: input.requestId,
      system_prompt: input.system,
      prompt: input.prompt,
      tools: input.tools,
      session: input.session,
      max_usd: input.maxUsd,
      timeout_ms: input.timeoutMs,
      ...(input.effort ? { effort: input.effort } : {}),
      // Pasted pictures: handed to the brain's own run manager, which puts them in the CLI's stream-json input.
      ...(input.images && input.images.length > 0 ? { images: input.images.map((i) => ({ media_type: i.mediaType, data: i.data })) } : {}),
    });
    if (checked.error) return turnFailure('bad_output', `turn_body:${checked.error}`);
    let run: { runId: string; token: string } | null = null;
    let calls = 0;
    let final: HikuTurnResult | null = null;
    let thrown: unknown = null;
    const pending: Promise<void>[] = [];
    const emit = (event: Record<string, unknown>) => {
      if (event.type === 'started') {
        run = { runId: String(event.run_id), token: String(event.run_token) };
        return;
      }
      const parsed = parseTurnEvent(JSON.stringify(event));
      switch (parsed.type) {
        case 'status':
          handlers.onStatus(parsed.text);
          break;
        case 'rate_limit':
          handlers.onRateLimit(parsed.rateLimit);
          break;
        case 'retry':
          handlers.onRetry?.(parsed.reason);
          break;
        case 'tool_call': {
          calls += 1;
          const current = run;
          pending.push(handlers.onToolCall(parsed.call).then((answer) => {
            if (current) manager.deliver(current.runId, current.token, { call_id: parsed.call.callId, text: answer.text, is_error: answer.isError, end_run: answer.endRun });
          }, (err: unknown) => {
            thrown = err;
            if (current) manager.cancel(current.runId, current.token);
          }));
          break;
        }
        case 'done':
          final = { ...parsed.result, toolCalls: calls };
          break;
        case 'error':
          final = { ok: false, code: parsed.code, detail: parsed.detail, usage: parsed.usage, costCumulative: parsed.costCumulative, session: parsed.session, toolCalls: calls };
          break;
        default:
          break;
      }
    };
    try {
      await manager.runTurn(checked.value, emit, input.signal);
    } catch {
      return turnFailure('spawn_failed', 'runner_threw', calls);
    }
    await Promise.allSettled(pending);
    if (thrown) throw thrown;
    return final ?? turnFailure('bad_output', 'stream_ended_without_result', calls);
  }

  /** Remove the private root and this driver's session folder (call once when the evaluation ends). */
  close(): void {
    const folder = this.sessionsFolder();
    for (const dir of [folder, this.root]) {
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    this.root = null;
    this.workDir = null;
    this.manager = null;
  }
}
