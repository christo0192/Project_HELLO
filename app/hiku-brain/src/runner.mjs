// One step = one stateless, tool-less `claude -p` run (design 3.1, 3.2; rulings R11 to R18).
//
// The runner spawns the pinned CLI with the R11 argv (an argument array, never a shell), an
// allowlisted child environment, an empty read-only working directory and a per-step temporary
// system-prompt file, writes the transcript to stdin, reads stream-json from stdout, and turns the
// run into either a success or one stable failure code (errors.mjs). It never logs or returns
// prompt, transcript, stderr, the token or the secret.

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CODES, codeForErrorName, codeForStatus, failure } from './errors.mjs';

/** Exactly the R11 argv (after the executable). `--json-schema` is deliberately absent (R11). */
export function buildArgv(config, systemPromptPath) {
  return [
    '-p',
    '--model', config.model,
    '--effort', config.effort,
    '--system-prompt-file', systemPromptPath,
    '--tools', '',
    '--disallowedTools', '*',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--max-turns', '1',
    '--max-budget-usd', config.stepMaxUsd,
    '--no-session-persistence',
    '--settings', '{"switchModelsOnFlag":false}',
    '--setting-sources', '',
    '--output-format', 'stream-json',
    '--verbose',
  ];
}

/** The only variables the CLI ever sees (design 3.2). Nothing is inherited except PATH. */
export const CHILD_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'DISABLE_UPDATES',
  'DISABLE_AUTOUPDATER',
  'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
]);

export function buildChildEnv(config, parentEnv = process.env) {
  const env = {
    PATH: parentEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: config.paths.home,
    CLAUDE_CONFIG_DIR: config.paths.configDir,
    DISABLE_UPDATES: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  if (config.oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = config.oauthToken;
  return env;
}

// ── Concurrency (design 3.6: brain concurrency 2, an extra step waits at most 30 s, then busy) ──

export class BusyError extends Error {
  constructor() { super('busy'); this.name = 'BusyError'; }
}
export class AbortedError extends Error {
  constructor() { super('aborted'); this.name = 'AbortedError'; }
}

export function createSemaphore(limit, { maxWaitMs = 30000, maxWaiting = 16 } = {}) {
  let inUse = 0;
  const waiters = [];
  const grant = () => {
    inUse += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inUse -= 1;
      const next = waiters.shift();
      if (next) next.wake();
    };
  };
  return {
    get inUse() { return inUse; },
    get waiting() { return waiters.length; },
    get limit() { return limit; },
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(new AbortedError());
      if (inUse < limit && waiters.length === 0) return Promise.resolve(grant());
      if (waiters.length >= maxWaiting || maxWaitMs === 0) return Promise.reject(new BusyError());
      return new Promise((resolve, reject) => {
        const waiter = {};
        const leave = () => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => { leave(); reject(new AbortedError()); };
        const timer = setTimeout(() => { leave(); reject(new BusyError()); }, maxWaitMs);
        waiter.wake = () => { leave(); resolve(grant()); };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiters.push(waiter);
      });
    },
  };
}

// ── stream-json reading ──

const BUILTIN_PLUGIN = /^[^@\s]+@builtin$/;
const NAME_LIST = (items) => items
  .map((item) => (typeof item === 'string' ? item : (item?.name ?? item?.source ?? '?')))
  .map((name) => String(name).replace(/[^A-Za-z0-9_.@:-]/g, '?').slice(0, 60))
  .join(',');

/** The R12 isolation assertion on the init event. Returns a breach detail, or null when clean. */
export function isolationProblem(init) {
  if (!Array.isArray(init.tools)) return 'init_tools_unreadable';
  if (init.tools.length > 0) return `init_tools:${NAME_LIST(init.tools)}`;
  if (!Array.isArray(init.mcp_servers)) return 'init_mcp_servers_unreadable';
  if (init.mcp_servers.length > 0) return `init_mcp_servers:${NAME_LIST(init.mcp_servers)}`;
  if (init.plugins !== undefined) {
    if (!Array.isArray(init.plugins)) return 'init_plugins_unreadable';
    const foreign = init.plugins.filter((p) => {
      const source = typeof p === 'string' ? p : p?.source;
      return typeof source !== 'string' || !BUILTIN_PLUGIN.test(source);
    });
    if (foreign.length > 0) return `init_plugins:${NAME_LIST(foreign)}`;
  }
  // `agents` lists built-in agent names and is ignored: no Agent tool exists (R12).
  return null;
}

function isHookEvent(event) {
  return (typeof event.type === 'string' && event.type.startsWith('hook_'))
    || (event.type === 'system' && typeof event.subtype === 'string' && event.subtype.startsWith('hook_'));
}

function toRateLimit(info) {
  if (!info || typeof info !== 'object') return null;
  const utilization = Number.isFinite(info.utilization) ? info.utilization : null;
  const resetsAt = Number.isFinite(info.resetsAt) ? new Date(info.resetsAt * 1000).toISOString() : null;
  return {
    utilization,
    type: typeof info.rateLimitType === 'string' ? info.rateLimitType : null,
    resets_at: resetsAt,
    status: typeof info.status === 'string' ? info.status : null,
  };
}

/** Accumulates what the classification needs from the event stream. */
export class StreamState {
  constructor() {
    this.lines = 0;
    this.unparseable = 0;
    this.inits = [];
    this.hookEvents = 0;
    this.assistantErrors = []; // [{ error, status }] from assistant events, in order
    this.retryErrors = []; // [{ error, status }] from system/api_retry, in order
    this.results = [];
    this.rateLimit = null;
    this.toolUse = false;
  }

  feed(line) {
    const trimmed = line.trim();
    if (trimmed === '') return;
    this.lines += 1;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      this.unparseable += 1;
      return;
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      this.unparseable += 1;
      return;
    }
    if (isHookEvent(event)) this.hookEvents += 1;
    if (event.type === 'system' && event.subtype === 'init') this.inits.push(event);
    else if (event.type === 'system' && event.subtype === 'api_retry') {
      this.retryErrors.push({ error: event.error, status: event.error_status });
    } else if (event.type === 'assistant') {
      if (typeof event.error === 'string' || Number.isInteger(event.api_error_status)) {
        this.assistantErrors.push({ error: event.error, status: event.api_error_status });
      }
      const content = event.message?.content;
      if (Array.isArray(content) && content.some((c) => c?.type === 'tool_use' || c?.type === 'server_tool_use')) {
        this.toolUse = true;
      }
    } else if (event.type === 'rate_limit_event') {
      this.rateLimit = toRateLimit(event.rate_limit_info) ?? this.rateLimit;
    } else if (event.type === 'result') {
      this.results.push(event);
    }
  }
}

function errorCode(state, result) {
  for (const { error, status } of [...state.assistantErrors].reverse()) {
    const code = codeForErrorName(error) ?? codeForStatus(status);
    if (code) return [code, `assistant_error:${error ?? status}`];
  }
  if (result) {
    const code = codeForStatus(result.api_error_status);
    if (code) return [code, `status:${result.api_error_status}`];
    if (result.subtype === 'error_max_budget_usd') return [CODES.STEP_BUDGET, 'error_max_budget_usd'];
  }
  for (const { error, status } of [...state.retryErrors].reverse()) {
    const code = codeForErrorName(error) ?? codeForStatus(status);
    if (code) return [code, `api_retry:${error ?? status}`];
  }
  return null;
}

function pickUsage(usage) {
  const n = (v) => (Number.isFinite(v) ? v : 0);
  return {
    input_tokens: n(usage?.input_tokens),
    output_tokens: n(usage?.output_tokens),
    cache_read_input_tokens: n(usage?.cache_read_input_tokens),
    cache_creation_input_tokens: n(usage?.cache_creation_input_tokens),
    thinking_tokens: n(usage?.output_tokens_details?.thinking_tokens),
  };
}

/**
 * Turn a finished run into a step result (R12 to R15, design 3.2 assertions).
 * Order: brain-side ends (spawn, cancel, timeout, output cap), then isolation (always first among
 * CLI outcomes, so a breach is never hidden behind an error), then stream integrity, then the
 * result: errors by `is_error` (R13, never by subtype), success with the model assertion.
 */
export function classify(state, run, config) {
  if (run.spawnError) return failure(CODES.SPAWN_FAILED, run.spawnError);
  if (run.cancelled) return failure(CODES.CANCELLED, 'caller_went_away');
  if (run.timedOut) return failure(CODES.TIMEOUT, `after_ms:${config.stepTimeoutMs}`);
  if (run.outputLimit) return failure(CODES.BAD_OUTPUT, 'output_limit');

  if (state.hookEvents > 0) return failure(CODES.ISOLATION_BREACH, 'hook_event');
  for (const init of state.inits) {
    const breach = isolationProblem(init);
    if (breach) return failure(CODES.ISOLATION_BREACH, breach);
  }

  if (state.unparseable > 0) return failure(CODES.BAD_OUTPUT, 'unparseable_line');
  if (state.inits.length > 1) return failure(CODES.BAD_OUTPUT, 'more_than_one_init');
  if (state.results.length > 1) return failure(CODES.BAD_OUTPUT, 'more_than_one_result');
  const result = state.results[0];

  if (!result || result.is_error !== false) {
    const found = errorCode(state, result);
    if (found) return failure(found[0], found[1]);
    if (!result) {
      return failure(CODES.BAD_OUTPUT, run.exitCode === 0 ? 'no_result' : `no_result_exit:${run.exitCode ?? run.signal}`);
    }
    return failure(CODES.BAD_OUTPUT, `cli_error:${typeof result.subtype === 'string' ? result.subtype : 'unknown'}`);
  }

  // Success path: everything must be proven before any text leaves the brain.
  const init = state.inits[0];
  if (!init) return failure(CODES.BAD_OUTPUT, 'no_init');
  if (init.model !== config.model) return failure(CODES.MODEL_MISMATCH, `init_model:${init.model}`);
  const usageModels = result.modelUsage && typeof result.modelUsage === 'object' ? Object.keys(result.modelUsage) : [];
  if (usageModels.length === 0 || usageModels.some((m) => m !== config.model)) {
    return failure(CODES.MODEL_MISMATCH, `usage_models:${usageModels.join(',') || 'none'}`);
  }
  if (state.toolUse) return failure(CODES.BAD_OUTPUT, 'tool_use');
  if (typeof result.result !== 'string') return failure(CODES.BAD_OUTPUT, 'no_text');
  if (run.exitCode !== 0) return failure(CODES.BAD_OUTPUT, `exit:${run.exitCode ?? run.signal}`);

  return {
    ok: true,
    text: result.result,
    model_reported: usageModels[0],
    usage: pickUsage(result.usage),
    cost_usd: Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null,
    duration_ms: run.durationMs,
    rate_limit: state.rateLimit,
    safety_stops: Number.isInteger(result.safety_stops) ? result.safety_stops : null,
    credential_expires_at: typeof result.credential_expires_at === 'string' ? result.credential_expires_at : null,
    effort_requested: config.effort,
  };
}

// ── the runner ──

const MAX_STDOUT_BYTES = 8 * 1024 * 1024;

/**
 * @param {object} options
 * @param {object} options.config     from readConfig()
 * @param {string} [options.command]  the CLI executable ('claude' from PATH in the image)
 * @param {string[]} [options.prefixArgs] arguments before the R11 argv (tests run a fake with node)
 * @param {Function} [options.spawnImpl]
 * @param {Function} [options.killImpl] (child, signal) => void; tests record the ladder with it
 * @param {{interruptToTermMs:number, termToKillMs:number}} [options.ladder]
 * @param {object} [options.parentEnv] where PATH comes from
 */
export function createRunner({
  config,
  command = 'claude',
  prefixArgs = [],
  spawnImpl = spawn,
  killImpl = (child, signal) => { child.kill(signal); },
  ladder = { interruptToTermMs: 2000, termToKillMs: 2000 },
  parentEnv = process.env,
  now = Date.now,
} = {}) {
  const semaphore = createSemaphore(config.concurrency, { maxWaitMs: config.queueWaitMs });
  const childEnv = () => buildChildEnv(config, parentEnv);

  // onStderr exists for the image self-check only (src/selfcheck.mjs); steps never pass it.
  function runOnce(args, { stdinText = '', timeoutMs, signal, onLine, onStderr }) {
    return new Promise((resolve) => {
      const run = { spawnError: null, cancelled: false, timedOut: false, outputLimit: false, exitCode: null, signal: null, durationMs: 0, signalsSent: [] };
      const started = now();
      let child;
      try {
        child = spawnImpl(command, [...prefixArgs, ...args], {
          cwd: config.paths.workDir,
          env: childEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
      } catch (err) {
        run.spawnError = err?.code ?? 'spawn_threw';
        resolve(run);
        return;
      }

      let exited = false;
      let settled = false;
      let stdoutBytes = 0;
      let pending = '';
      const timers = [];
      const finish = () => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        signal?.removeEventListener('abort', onAbort);
        run.durationMs = now() - started;
        resolve(run);
      };

      // The ladder: SIGINT (headless: ends the turn cleanly), SIGTERM after 2 s, SIGKILL after 2 s more.
      let terminating = false;
      const send = (sig) => {
        if (exited) return;
        run.signalsSent.push(sig);
        try { killImpl(child, sig); } catch { /* already gone */ }
      };
      const terminate = () => {
        if (terminating) return;
        terminating = true;
        send('SIGINT');
        timers.push(setTimeout(() => {
          send('SIGTERM');
          timers.push(setTimeout(() => send('SIGKILL'), ladder.termToKillMs));
        }, ladder.interruptToTermMs));
      };
      const onAbort = () => { run.cancelled = true; terminate(); };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      if (timeoutMs) timers.push(setTimeout(() => { run.timedOut = true; terminate(); }, timeoutMs));

      child.on('error', (err) => {
        // ENOENT and friends arrive here instead of a throw.
        if (!run.spawnError && !exited) run.spawnError = err?.code ?? 'spawn_error';
        exited = true;
        finish();
      });
      child.stdout.on('data', (chunk) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          if (!run.outputLimit) { run.outputLimit = true; terminate(); }
          return;
        }
        pending += chunk.toString('utf8');
        let nl;
        while ((nl = pending.indexOf('\n')) >= 0) {
          onLine?.(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
        }
      });
      // stderr is drained and dropped: a step never logs or returns it.
      child.stderr.on('data', (chunk) => { onStderr?.(chunk); });
      child.stdin.on('error', () => { /* the CLI may exit before reading all of stdin */ });
      child.on('exit', (code, sig) => {
        exited = true;
        run.exitCode = code;
        run.signal = sig;
      });
      child.on('close', (code, sig) => {
        exited = true;
        if (run.exitCode === null) run.exitCode = code;
        if (run.signal === null) run.signal = sig;
        if (pending !== '') { onLine?.(pending); pending = ''; }
        finish();
      });
      child.stdin.end(stdinText, 'utf8');
    });
  }

  /**
   * Run one step. Resolves to a success or { ok:false, code, detail }; never rejects.
   * @param {{systemPrompt:string, transcript:string, signal?:AbortSignal}} input
   */
  async function step({ systemPrompt, transcript, signal }) {
    let release;
    try {
      release = await semaphore.acquire(signal);
    } catch (err) {
      return err instanceof BusyError ? failure(CODES.BUSY, 'all_slots_taken') : failure(CODES.CANCELLED, 'caller_went_away');
    }
    let dir = null;
    try {
      try {
        dir = await mkdtemp(path.join(config.paths.tmpDir, 'step-'));
        await writeFile(path.join(dir, 'system.txt'), systemPrompt, { encoding: 'utf8', mode: 0o600 });
      } catch (err) {
        return failure(CODES.SPAWN_FAILED, `prompt_file:${err?.code ?? 'error'}`);
      }
      const state = new StreamState();
      const run = await runOnce(buildArgv(config, path.join(dir, 'system.txt')), {
        stdinText: transcript,
        timeoutMs: config.stepTimeoutMs,
        signal,
        onLine: (line) => state.feed(line),
      });
      const result = classify(state, run, config);
      return Object.defineProperty(result, 'signalsSent', { value: run.signalsSent, enumerable: false });
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      release();
    }
  }

  /** `claude --version` with the child environment. Resolves to the version string or null. */
  async function cliVersion({ timeoutMs = 20000 } = {}) {
    let out = '';
    const run = await runOnce(['--version'], { timeoutMs, onLine: (line) => { out += `${line}\n`; } });
    if (run.spawnError || run.timedOut || run.exitCode !== 0) return null;
    const match = out.match(/\b([0-9]+\.[0-9]+\.[0-9]+)\b/);
    return match ? match[1] : null;
  }

  return { step, cliVersion, semaphore, runOnce };
}
