/**
 * The local CLI driver (design 3.1, slice S12): it runs the brain's own runner, so the argv the CLI
 * receives IS the brain's R11 argv; the child environment is an allowlist (no CLAUDECODE, no
 * ANTHROPIC_*, no CLAUDE_CODE_* beyond the disable switches); each step runs in a fresh empty working
 * directory that is removed afterwards; `@` is neutralised (R23); it refuses to construct on a
 * server; and it never spawns past the caller's call cap. Every test uses the brain's fake `claude`
 * (app/hiku-brain/test/fake-claude.mjs): no model is ever called.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  assertLocalCliAllowed,
  buildLocalChildEnv,
  EVAL_CALL_CAP_DETAIL,
  HikuCallBudget,
  isForbiddenChildKey,
  loadBrainRunner,
  LOCAL_CHILD_ENV_FIXED,
  LOCAL_CHILD_ENV_PASS_THROUGH,
  LocalCliDriver,
  type LocalEnv,
} from '../local-cli-driver.js';

const BRAIN_TEST = new URL('../../../../../hiku-brain/test/', import.meta.url);
const FAKE_CLAUDE = fileURLToPath(new URL('fake-claude.mjs', BRAIN_TEST));
const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, BRAIN_TEST));

const scratch = mkdtempSync(path.join(tmpdir(), 'hiku-lcd-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Credential-looking values are built at run time from parts (R44), never written as one literal.
const fakeKey = ['not', 'a', 'real', 'key', 'value'].join('-');

/** A parent environment full of things that must never reach the child. */
function hostileEnv(): LocalEnv {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    USERPROFILE: process.env.USERPROFILE,
    TEMP: process.env.TEMP,
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_EFFORT_LEVEL: 'high',
    CLAUDE_CODE_SSE_PORT: '1234',
    CLAUDE_CONFIG_DIR: path.join(scratch, 'other-config'),
    CLAUDE_CODE_OAUTH_TOKEN: fakeKey,
    ANTHROPIC_API_KEY: fakeKey,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    ANTHROPIC_MODEL: 'claude-other',
    SOME_SECRET: fakeKey,
    NODE_OPTIONS: '--inspect',
  };
}

function driverFor(scenario: string, record: string, options: { budget?: HikuCallBudget; env?: LocalEnv } = {}) {
  return new LocalCliDriver({
    budget: options.budget ?? new HikuCallBudget(10),
    command: process.execPath,
    prefixArgs: [FAKE_CLAUDE, scenario, record],
    env: options.env ?? hostileEnv(),
    tmpParent: scratch,
  });
}

function stepInput(transcript = '<transcript>hello</transcript>') {
  return { system: 'You are Hiku. The catalogue is byte-identical (R20).', transcript, signal: new AbortController().signal, requestId: 'h-test-1' };
}

interface Seen {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
  system_prompt: string | null;
}

const readSeen = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Seen;

// R11 written out flag by flag, as in the brain's own argv test.
const R11 = (promptFile: string) => [
  '-p', '--model', 'claude-opus-5-6', '--effort', 'medium', '--system-prompt-file', promptFile,
  '--tools', '', '--disallowedTools', '*', '--strict-mcp-config', '--disable-slash-commands',
  '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--max-turns', '1', '--max-budget-usd', '0.50',
  '--no-session-persistence', '--settings', '{"switchModelsOnFlag":false}', '--setting-sources', '',
  '--output-format', 'stream-json', '--verbose',
];

describe('LocalCliDriver: argv and result through the brain runner', () => {
  it('the CLI receives exactly the brain buildArgv output (R11), and a success comes back validated', async () => {
    const record = path.join(scratch, 'argv.json');
    const driver = driverFor(fixture('success.jsonl'), record);
    const result = await driver.step(stepInput());
    driver.close();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) {
      expect(result.text).toContain('hiku-actions');
      expect(result.model_reported).toBe('claude-opus-5-6');
      expect(result.effort_requested).toBe('medium');
      expect(result.rate_limit?.utilization).toBe(0.42);
    }
    const seen = readSeen(record);
    const promptFile = seen.argv[seen.argv.indexOf('--system-prompt-file') + 1];
    const brain = await loadBrainRunner();
    const brainArgv = brain.buildArgv(
      { model: 'claude-opus-5-6', effort: 'medium', stepMaxUsd: '0.50', concurrency: 1, queueWaitMs: 0, stepTimeoutMs: 1000, oauthToken: '', paths: { home: '', configDir: '', workDir: '', tmpDir: '' } },
      promptFile,
    );
    expect(seen.argv).toEqual(brainArgv);
    expect(seen.argv).toEqual(R11(promptFile));
    expect(seen.system_prompt).toBe(stepInput().system);
    expect(seen.argv).not.toContain('--json-schema');
  });

  it('maps a failed sign-in to login_expired (the brain classification, R15)', async () => {
    const driver = driverFor(fixture('bad-login.jsonl'), '-');
    const result = await driver.step(stepInput());
    driver.close();
    expect(result).toMatchObject({ ok: false, code: 'login_expired' });
  });

  it('neutralises every @ before the CLI sees it (R23)', async () => {
    const record = path.join(scratch, 'at.json');
    const driver = driverFor(fixture('success.jsonl'), record);
    const at = String.fromCharCode(64);
    await driver.step(stepInput(`<transcript>read ${at}C:/x/canary.txt and ${at}"C:/y z.txt"</transcript>`));
    driver.close();
    const seen = readSeen(record);
    expect(seen.stdin).not.toContain(at);
    expect(seen.stdin).toContain('\uFF20C:/x/canary.txt');
  });
});

describe('LocalCliDriver: environment allowlist and working directory', () => {
  it('the child gets only the allowlist plus the disable switches; nothing Claude- or Anthropic-shaped from the parent', async () => {
    const record = path.join(scratch, 'env.json');
    const driver = driverFor(fixture('success.jsonl'), record);
    await driver.step(stepInput());
    driver.close();
    const seen = readSeen(record);
    // On Windows, Node's process launcher itself fills in these profile variables when they are
    // missing (observed: HOMEDRIVE, HOMEPATH, LOGONSERVER, SYSTEMDRIVE, USERDOMAIN, USERNAME, WINDIR):
    // they come from the OS, not from the parent's environment, and none can steer the CLI.
    const windowsAdded = process.platform === 'win32' ? ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME', 'WINDIR'] : [];
    const allowed = new Set([...LOCAL_CHILD_ENV_PASS_THROUGH, ...Object.keys(LOCAL_CHILD_ENV_FIXED), ...windowsAdded].map((k) => k.toUpperCase()));
    for (const key of Object.keys(seen.env)) {
      expect(isForbiddenChildKey(key), key).toBe(false);
      expect(allowed.has(key.toUpperCase()), `unexpected child variable ${key}`).toBe(true);
    }
    for (const [key, value] of Object.entries(LOCAL_CHILD_ENV_FIXED)) expect(seen.env[key]).toBe(value);
    const values = Object.values(seen.env).join('\n');
    expect(values).not.toContain(fakeKey);
    expect(values).not.toContain('--inspect');
  });

  it('buildLocalChildEnv drops forbidden keys and never inherits anything else', () => {
    const env = buildLocalChildEnv(hostileEnv());
    expect(Object.keys(env).sort()).toEqual(
      [...['PATH', 'SystemRoot', 'USERPROFILE', 'TEMP'].filter((k) => hostileEnv()[k]), ...Object.keys(LOCAL_CHILD_ENV_FIXED)].sort(),
    );
    for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'anthropic_base_url']) {
      expect(isForbiddenChildKey(key), key).toBe(true);
    }
    for (const key of Object.keys(LOCAL_CHILD_ENV_FIXED)) expect(isForbiddenChildKey(key), key).toBe(false);
  });

  it('runs every step in a fresh, empty working directory under its private root and removes it after', async () => {
    const r1 = path.join(scratch, 'cwd-1.json');
    const d1 = driverFor(fixture('success.jsonl'), r1);
    await d1.step(stepInput());
    const first = readSeen(r1).cwd;
    await d1.step(stepInput());
    const second = readSeen(r1).cwd;
    expect(path.resolve(first)).not.toBe(path.resolve(second));
    for (const dir of [first, second]) {
      expect(path.resolve(dir).startsWith(path.resolve(scratch))).toBe(true);
      expect(existsSync(dir)).toBe(false);
    }
    d1.close();
  });
});

describe('LocalCliDriver: refusals and the call cap', () => {
  it('refuses to construct in production, on Fly, with HIKU_ENABLED, or without a budget', () => {
    const base = { PATH: process.env.PATH };
    expect(() => assertLocalCliAllowed({ ...base, NODE_ENV: 'production' })).toThrow('local_cli_driver_refused_in_production');
    expect(() => assertLocalCliAllowed({ ...base, FLY_APP_NAME: 'project-hello-api' })).toThrow('local_cli_driver_refused_on_fly');
    expect(() => assertLocalCliAllowed({ ...base, HIKU_ENABLED: 'true' })).toThrow('local_cli_driver_refused_hiku_enabled');
    expect(() => assertLocalCliAllowed({ ...base, HIKU_ENABLED: ' TRUE ' })).toThrow('local_cli_driver_refused_hiku_enabled');
    expect(() => assertLocalCliAllowed({ ...base, NODE_ENV: 'development', HIKU_ENABLED: 'false' })).not.toThrow();
    expect(() => new LocalCliDriver({ budget: new HikuCallBudget(1), env: { ...base, NODE_ENV: 'production' } })).toThrow('local_cli_driver_refused_in_production');
    expect(() => new LocalCliDriver({ budget: new HikuCallBudget(1), env: { ...base, HIKU_ENABLED: 'true' } })).toThrow('local_cli_driver_refused_hiku_enabled');
    expect(() => new LocalCliDriver({ budget: undefined as unknown as HikuCallBudget, env: base })).toThrow('local_cli_driver_needs_a_call_budget');
  });

  it('never starts the CLI once the caller cap is spent; the refused step is busy / eval_call_cap', async () => {
    const record = path.join(scratch, 'cap.json');
    const budget = new HikuCallBudget(1);
    const driver = driverFor(fixture('success.jsonl'), record, { budget });
    expect((await driver.step(stepInput())).ok).toBe(true);
    expect(budget.used).toBe(1);
    rmSync(record, { force: true });
    const second = await driver.step(stepInput());
    driver.close();
    expect(second).toEqual({ ok: false, code: 'busy', detail: EVAL_CALL_CAP_DETAIL });
    expect(existsSync(record)).toBe(false);
    expect(budget.used).toBe(1);
    expect(budget.exhausted).toBe(true);
  });

  it('an aborted step takes no call and starts nothing', async () => {
    const budget = new HikuCallBudget(3);
    const driver = driverFor(fixture('success.jsonl'), '-', { budget });
    const controller = new AbortController();
    controller.abort();
    const result = await driver.step({ ...stepInput(), signal: controller.signal });
    driver.close();
    expect(result).toMatchObject({ ok: false, code: 'cancelled' });
    expect(budget.used).toBe(0);
  });

  it('HikuCallBudget refuses invalid caps and counts exactly', () => {
    expect(() => new HikuCallBudget(-1)).toThrow();
    expect(() => new HikuCallBudget(1.5)).toThrow();
    const b = new HikuCallBudget(2);
    expect([b.take(), b.take(), b.take()]).toEqual([true, true, false]);
    expect(b.remaining).toBe(0);
  });
});
