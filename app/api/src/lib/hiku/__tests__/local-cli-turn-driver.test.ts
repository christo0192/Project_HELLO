/**
 * Calibration slice 2: the local continuous-run driver drives the brain's own run manager in process, with the
 * brain's fake CLI (it speaks MCP to the real forwarder). No model call.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HikuCallBudget } from '../local-cli-driver.js';
import { LocalCliTurnDriver } from '../local-cli-turn-driver.js';
import type { HikuTurnHandlers } from '../turn-client.js';

const FAKE = fileURLToPath(new URL('../../../../../hiku-brain/test/fake-claude-turn.mjs', import.meta.url));
const TOOLS = [
  { name: 'agents__list', description: 'Lists agents.', input_schema: { type: 'object' } },
  { name: 'ask_user', description: 'Choices.', input_schema: { type: 'object' } },
];

describe('LocalCliTurnDriver', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('runs one question through the brain run manager: a tool call answered, done with the session; one budget call per run', async () => {
    const profile = mkdtempSync(path.join(tmpdir(), 'hiku-local-turn-'));
    dirs.push(profile);
    const budget = new HikuCallBudget(5);
    const driver = new LocalCliTurnDriver({
      budget,
      command: process.execPath,
      prefixArgs: [FAKE, 'answer', path.join(profile, 'argv.jsonl')],
      env: { PATH: process.env.PATH, USERPROFILE: profile, HOME: profile, SystemRoot: process.env.SystemRoot, TEMP: profile, TMP: profile },
      tmpParent: profile,
      cliVersion: '2.1.347',
    });
    const status: string[] = [];
    const handlers: HikuTurnHandlers = {
      onStatus: (t) => { status.push(t); },
      onRateLimit: () => undefined,
      onToolCall: async (call) => ({ text: `${call.name} says two`, isError: false, endRun: false }),
    };
    const input = { requestId: 'req-local-0001', system: 'sys', prompt: 'how many?', tools: TOOLS, session: null, maxUsd: 2, timeoutMs: 60_000, signal: new AbortController().signal };
    const result = await driver.turn(input, handlers);
    expect(result).toMatchObject({ ok: true, text: 'Answer after agents__list says two.', costCumulative: 0.25, toolCalls: 1, session: { cliVersion: '2.1.347' } });
    expect(status[0]).toMatch(/^Looking/);
    expect(budget.used).toBe(1);
    const folder = driver.sessionsFolder();
    expect(folder && existsSync(folder)).toBe(true);
    // The next question resumes the session the first one left.
    if (!result.ok || !result.session?.data) throw new Error('no session');
    const again = await driver.turn({ ...input, requestId: 'req-local-0002', session: { id: result.session.id, data: result.session.data } }, handlers);
    expect(again.ok).toBe(true);
    expect(budget.used).toBe(2);
    driver.close();
    expect(existsSync(folder as string)).toBe(false);
  }, 60_000);

  it('refuses on a server, and answers busy when the budget is spent', async () => {
    expect(() => new LocalCliTurnDriver({ budget: new HikuCallBudget(1), env: { FLY_APP_NAME: 'x' } })).toThrow('local_cli_driver_refused_on_fly');
    const driver = new LocalCliTurnDriver({ budget: new HikuCallBudget(0), env: {} });
    const result = await driver.turn({ requestId: 'req-local-0003', system: 's', prompt: 'p', tools: TOOLS, session: null, maxUsd: 1, timeoutMs: 60_000, signal: new AbortController().signal }, {
      onStatus: () => undefined, onRateLimit: () => undefined, onToolCall: async () => ({ text: '', isError: false, endRun: false }),
    });
    expect(result).toMatchObject({ ok: false, code: 'busy', detail: 'eval_call_cap' });
  });
});
