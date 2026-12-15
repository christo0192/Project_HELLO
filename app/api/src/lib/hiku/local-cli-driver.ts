/**
 * Ask Hiku: the local CLI driver (design 3.1 `LocalCliDriver`, slice S12; rulings R8, R11 to R16,
 * R23). DEVELOPMENT AND EVALUATION ONLY: it runs the `claude` CLI installed and signed in on the
 * machine it runs on, one stateless tool-less step per call, so the offline evaluation
 * (scripts/hiku-eval) can drive the real engine with the real model. Nothing the server runs
 * imports this file (a test greps for that).
 *
 * It does NOT re-implement the brain. It loads the brain's own runner
 * (app/hiku-brain/src/runner.mjs) and uses it unchanged: the exact R11 argv (`buildArgv`), the `@`
 * neutralisation and fail-closed guard (R23), the stream-json reader, the R12 isolation assertion,
 * the R13 to R15 failure classification, the per-step system-prompt file and the stop ladder. The
 * runner's answer then goes through `parseBrainStepBody` (brain-driver.ts), the same validation the
 * production `BrainDriver` applies to the brain's HTTP answer. Only two things differ, both local
 * necessities the S0 spike settled (C:\tmp\m047\s0\spike.mjs):
 *
 *  1. The child environment. The brain sets an empty `CLAUDE_CONFIG_DIR` and passes its own token;
 *     on a laptop the stored login lives under the user profile, so the config directory cannot be
 *     emptied. The child gets an allowlist instead (`buildLocalChildEnv`): the Windows process
 *     essentials and the profile paths as they are, plus the four disable switches. Never
 *     `CLAUDECODE`, never any `ANTHROPIC_*`, never a `CLAUDE_CODE_*` other than the documented
 *     disable switches, never `CLAUDE_CONFIG_DIR` or a token: the step uses the signed-in login and
 *     nothing an outer Claude Code session exports can steer it. `--setting-sources ""` (in R11)
 *     keeps the user's own settings, hooks and plugins out.
 *  2. A fresh, empty working directory per step, under a private temporary root, removed after.
 *
 * Guards: it refuses to CONSTRUCT when `NODE_ENV=production`, when `FLY_APP_NAME` is set (design
 * T20) or when `HIKU_ENABLED` is true, so it can never stand in for the brain on a server. Every step
 * first takes one call from a caller-owned `HikuCallBudget` (R8: the evaluation is capped); when the
 * budget is spent the step answers `busy` / `eval_call_cap` without starting anything (R32: a step
 * that never reached the model costs nothing).
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseBrainStepBody } from './brain-driver.js';
import { driverFailure, type HikuModelDriver, type HikuStepInput, type HikuStepResult } from './driver.js';

/** The brain runner module, as far as this driver uses it (app/hiku-brain/src/runner.mjs). */
export interface BrainRunnerConfig {
  model: string;
  effort: string;
  stepMaxUsd: string;
  concurrency: number;
  queueWaitMs: number;
  stepTimeoutMs: number;
  oauthToken: string;
  paths: { home: string; configDir: string; workDir: string; tmpDir: string };
}

export interface BrainRunner {
  step(input: { systemPrompt: string; transcript: string; signal?: AbortSignal }): Promise<unknown>;
}

export interface BrainRunnerModule {
  buildArgv(config: BrainRunnerConfig, systemPromptPath: string): string[];
  neutralizeAt(text: string): string;
  createRunner(options: {
    config: BrainRunnerConfig;
    command?: string;
    prefixArgs?: string[];
    spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => unknown;
  }): BrainRunner;
}

/** Where the brain's runner lives, from this file (src/lib/hiku -> app/hiku-brain/src). */
export const BRAIN_RUNNER_URL = new URL('../../../../hiku-brain/src/runner.mjs', import.meta.url);

/** Load the brain's runner module (dynamic, so the API's compiler never follows it). */
export async function loadBrainRunner(url: URL = BRAIN_RUNNER_URL): Promise<BrainRunnerModule> {
  const mod = (await import(/* @vite-ignore */ url.href)) as Partial<BrainRunnerModule>;
  if (typeof mod.createRunner !== 'function' || typeof mod.buildArgv !== 'function' || typeof mod.neutralizeAt !== 'function') {
    throw new Error('brain_runner_module_invalid');
  }
  return mod as BrainRunnerModule;
}

export type LocalEnv = Readonly<Record<string, string | undefined>>;

/**
 * Passed through from the parent as they are (the S0 list): what the CLI needs to find its stored
 * login and to run as a Windows process. Nothing else is inherited.
 */
export const LOCAL_CHILD_ENV_PASS_THROUGH = Object.freeze([
  'PATH',
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'windir',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
]);

// (On Windows, Node's process launcher also fills in HOMEDRIVE, HOMEPATH, USERNAME and similar
// profile variables when they are missing; they come from the OS, not from the parent.)

/** Always set in the child (design 3.2 and S0): no CLAUDE.md, no auto memory, no telemetry, no updates. */
export const LOCAL_CHILD_ENV_FIXED = Object.freeze({
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_UPDATES: '1',
});

const ALLOWED_CLAUDE_KEYS = new Set(Object.keys(LOCAL_CHILD_ENV_FIXED).filter((k) => k.startsWith('CLAUDE')));

/** Keys that must never reach the child, whatever the lists above say (checked case-insensitively). */
export function isForbiddenChildKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (upper === 'CLAUDECODE' || upper === 'CLAUDE_CONFIG_DIR' || upper.startsWith('ANTHROPIC')) return true;
  if (upper.startsWith('CLAUDE') && !ALLOWED_CLAUDE_KEYS.has(upper)) return true;
  return false;
}

/** The child environment: built from the allowlist, never inherited. Throws if a forbidden key slipped in. */
export function buildLocalChildEnv(parentEnv: LocalEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of LOCAL_CHILD_ENV_PASS_THROUGH) {
    const value = parentEnv[key];
    if (typeof value === 'string' && value !== '') env[key] = value;
  }
  Object.assign(env, LOCAL_CHILD_ENV_FIXED);
  for (const key of Object.keys(env)) {
    if (isForbiddenChildKey(key)) throw new Error(`local_cli_env_forbidden_key:${key}`);
  }
  return env;
}

/** Throws when this machine looks like a server (design 3.1 and T20; slice brief). */
export function assertLocalCliAllowed(env: LocalEnv): void {
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') throw new Error('local_cli_driver_refused_in_production');
  if ((env.FLY_APP_NAME ?? '').trim() !== '') throw new Error('local_cli_driver_refused_on_fly');
  if ((env.HIKU_ENABLED ?? '').trim().toLowerCase() === 'true') throw new Error('local_cli_driver_refused_hiku_enabled');
}

/** A hard cap on model calls, owned by the caller and shared by every driver it hands it to (R8). */
export class HikuCallBudget {
  private usedCalls = 0;

  constructor(readonly max: number) {
    if (!Number.isInteger(max) || max < 0) throw new Error('hiku_call_budget_invalid');
  }

  get used(): number {
    return this.usedCalls;
  }

  get remaining(): number {
    return Math.max(0, this.max - this.usedCalls);
  }

  get exhausted(): boolean {
    return this.usedCalls >= this.max;
  }

  /** Take one call; false (and nothing taken) when the cap is reached. */
  take(): boolean {
    if (this.usedCalls >= this.max) return false;
    this.usedCalls += 1;
    return true;
  }
}

export interface LocalCliDriverOptions {
  /** The caller's hard cap (shared across every case of an evaluation run). */
  budget: HikuCallBudget;
  /** The executable (`claude` from PATH by default). */
  command?: string;
  /** Arguments before the R11 argv (tests run a fake `claude` with node). */
  prefixArgs?: string[];
  /** Where the refusal checks and the pass-through values come from (default `process.env`). */
  env?: LocalEnv;
  model?: string;
  effort?: string;
  /** The R11 per-step budget, as the brain writes it ("0.50"). */
  stepMaxUsd?: string;
  stepTimeoutMs?: number;
  /** Parent of the private temporary root (default the OS temporary directory). */
  tmpParent?: string;
  /** Test seam: another runner module. */
  runnerModule?: BrainRunnerModule;
  runnerUrl?: URL;
}

export const EVAL_CALL_CAP_DETAIL = 'eval_call_cap';

export class LocalCliDriver implements HikuModelDriver {
  readonly name = 'local-cli';
  private readonly budget: HikuCallBudget;
  private readonly command: string;
  private readonly prefixArgs: string[];
  private readonly childEnv: Record<string, string>;
  private readonly config: Omit<BrainRunnerConfig, 'paths'>;
  private readonly tmpParent: string;
  private readonly runnerUrl: URL;
  private runnerModule: BrainRunnerModule | null;
  private root: string | null = null;

  constructor(options: LocalCliDriverOptions) {
    const env = options.env ?? process.env;
    assertLocalCliAllowed(env);
    if (!(options.budget instanceof HikuCallBudget)) throw new Error('local_cli_driver_needs_a_call_budget');
    this.budget = options.budget;
    this.command = options.command ?? 'claude';
    this.prefixArgs = [...(options.prefixArgs ?? [])];
    this.childEnv = buildLocalChildEnv(env);
    const stepMaxUsd = options.stepMaxUsd ?? '0.50';
    if (!/^[0-9]{1,2}\.[0-9]{2}$/.test(stepMaxUsd)) throw new Error('local_cli_step_max_usd_invalid');
    this.config = {
      model: options.model ?? 'claude-opus-5-5',
      effort: options.effort ?? 'medium',
      stepMaxUsd,
      concurrency: 1,
      queueWaitMs: 0,
      stepTimeoutMs: options.stepTimeoutMs ?? 115_000,
      oauthToken: '',
    };
    this.tmpParent = options.tmpParent ?? tmpdir();
    this.runnerUrl = options.runnerUrl ?? BRAIN_RUNNER_URL;
    this.runnerModule = options.runnerModule ?? null;
  }

  /** The child environment every step gets (exposed for the tests and the eval README). */
  get childEnvironment(): Readonly<Record<string, string>> {
    return { ...this.childEnv };
  }

  private privateRoot(): string {
    if (!this.root) this.root = mkdtempSync(path.join(this.tmpParent, 'hiku-eval-'));
    return this.root;
  }

  async step(input: HikuStepInput): Promise<HikuStepResult> {
    if (input.signal.aborted) return driverFailure('cancelled', 'aborted_before_send');
    if (!this.budget.take()) return driverFailure('busy', EVAL_CALL_CAP_DETAIL);
    let mod: BrainRunnerModule;
    try {
      mod = this.runnerModule ?? (this.runnerModule = await loadBrainRunner(this.runnerUrl));
    } catch {
      return driverFailure('spawn_failed', 'brain_runner_not_loaded');
    }
    let workDir: string;
    try {
      // A fresh, empty working directory for this one step.
      workDir = mkdtempSync(path.join(this.privateRoot(), 'cwd-'));
    } catch {
      return driverFailure('spawn_failed', 'work_dir');
    }
    const childEnv = this.childEnv;
    const config: BrainRunnerConfig = {
      ...this.config,
      // home / configDir only feed the brain's own child environment, which is replaced below.
      paths: { home: workDir, configDir: workDir, workDir, tmpDir: this.privateRoot() },
    };
    try {
      const runner = mod.createRunner({
        config,
        command: this.command,
        prefixArgs: this.prefixArgs,
        // The brain's spawn with exactly one change: the local allowlisted environment.
        spawnImpl: (command, args, spawnOptions) => spawn(command, [...args], { ...spawnOptions, env: { ...childEnv } }),
      });
      const raw = await runner.step({ systemPrompt: input.system, transcript: input.transcript, signal: input.signal });
      return parseBrainStepBody(raw);
    } catch {
      return driverFailure('spawn_failed', 'runner_threw');
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // best effort; the private root is removed by close()
      }
    }
  }

  /** Remove the private temporary root (call once when the evaluation ends). */
  close(): void {
    if (this.root) {
      try {
        rmSync(this.root, { recursive: true, force: true });
      } catch {
        // best effort
      }
      this.root = null;
    }
  }
}
