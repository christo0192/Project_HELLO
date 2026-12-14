/**
 * The composition root (M047 S3.2): nothing is built while HIKU_ENABLED is not exactly "true"; when
 * on, one engine with the read tools, the system prompt once, the brain driver only when configured,
 * the sweeper on the scheduler; a turn whose runner rejects is closed with a user-visible message;
 * every Hiku variable is visible to the env-contract checker; the build copies the system prompt.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { firstNameFromEmail, hikuVisibleFor } from '../access.js';
import { MemoryHikuChatStore } from '../chat-store.js';
import { MemoryHikuStore } from '../memory-store.js';
import { HIKU_TEXT } from '../messages.js';
import { loadSystemPromptText } from '../render.js';
import { createHikuRuntime, hikuMachineId, UNCONFIGURED_DRIVER, type HikuRuntimeHandle } from '../runtime.js';
import { ScriptedDriver } from '../scripted-driver.js';
import { hikuTestConfig, USER_ID } from './helpers.js';

const AT = String.fromCharCode(64);
const here = (p: string) => new URL(p, import.meta.url);

afterEach(() => vi.restoreAllMocks());

function factories() {
  return { makeStore: vi.fn(() => new MemoryHikuStore()), makeChatStore: vi.fn(), makeDriver: vi.fn(() => new ScriptedDriver([])), log: vi.fn() };
}

describe('createHikuRuntime: switched off', () => {
  it.each([[{}], [{ HIKU_ENABLED: 'false' }], [{ HIKU_ENABLED: 'True' }], [{ HIKU_ENABLED: '1' }], [{ HIKU_ENABLED: '' }]])(
    'builds nothing for %j, even with no brain settings at all',
    (env) => {
      const f = factories();
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const intervals = vi.spyOn(globalThis, 'setInterval');
      expect(createHikuRuntime({ env, ...f })).toBeNull();
      expect(f.makeStore).not.toHaveBeenCalled();
      expect(f.makeChatStore).not.toHaveBeenCalled();
      expect(f.makeDriver).not.toHaveBeenCalled();
      expect(f.log).not.toHaveBeenCalled();
      expect(timers).not.toHaveBeenCalled();
      expect(intervals).not.toHaveBeenCalled();
    },
  );

  it('never reads a Supabase client when off', () => {
    const client = new Proxy({}, { get: () => { throw new Error('touched'); } });
    expect(createHikuRuntime({ env: {}, supabase: client as never })).toBeNull();
  });
});

describe('createHikuRuntime: switched on', () => {
  let rt: HikuRuntimeHandle | null = null;
  afterEach(async () => { await rt?.stop(); rt = null; });

  it('builds one engine with the nine read tools, the unconfigured driver without a brain, and a stopped sweeper', () => {
    const mem = new MemoryHikuStore();
    const log = vi.fn();
    rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), machineId: 'm-1', log });
    expect(rt).not.toBeNull();
    expect(rt!.registry.size).toBe(9);
    expect(rt!.machineId).toBe('m-1');
    expect(rt!.systemPrompt.text).not.toContain(AT);
    expect(rt!.scheduler.health().loops.map((l) => l.name)).toEqual(['hiku-sweeper']);
    expect(rt!.scheduler.health().loops.every((l) => !l.running)).toBe(true);
    expect(log).toHaveBeenCalledWith('hiku_brain_not_configured');
    // Nobody is in the pilot by default.
    expect(rt!.visibleFor({ id: USER_ID, email: null, appRole: 'admin' })).toBe(false);
  });

  it('logs config problems by name only', () => {
    const log = vi.fn();
    const mem = new MemoryHikuStore();
    rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true', HIKU_BRAIN_SECRET: 'short-value-xyz' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), log });
    const text = JSON.stringify(log.mock.calls);
    expect(text).toContain('HIKU_BRAIN_SECRET');
    expect(text).not.toContain('short-value-xyz');
  });

  it('the unconfigured driver fails every step before any model, at no cost', async () => {
    const r = await UNCONFIGURED_DRIVER.step({ system: 's', transcript: 't', signal: new AbortController().signal, requestId: 'r1' });
    expect(r).toEqual({ ok: false, code: 'spawn_failed', detail: 'brain_not_configured' });
  });

  it('a turn whose runner rejects never throws and ends with "Something went wrong" (R29-safe: the same machine)', async () => {
    const mem = new MemoryHikuStore();
    rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: '*' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), makeDriver: () => new ScriptedDriver([]), machineId: 'm-1', log: vi.fn() });
    const c = mem.addConversation({ ownerId: USER_ID });
    await mem.appendMessage({ conversationId: c.id, author: 'user', kind: 'text', body: 'hi', clientMessageId: '33333333-3333-4333-8333-333333333333' });
    const q = await rt!.engine.enqueue({ conversationId: c.id, userId: USER_ID, trigger: 'message' });
    expect(q.status).toBe('queued');
    const turnId = (q as { turnId: string }).turnId;
    vi.spyOn(rt!.engine, 'runTurn').mockRejectedValueOnce(new Error('store down'));
    await expect(rt!.startTurn({ turnId, conversationId: c.id, user: { id: USER_ID, role: 'admin', firstName: 'Dana' }, session: { token: 'tok', userId: USER_ID, clientIp: null }, progress: null })).resolves.toBeUndefined();
    expect((await mem.getTurn(turnId))?.state).toBe('failed');
    expect(mem.messagesOf(c.id).at(-1)).toMatchObject({ author: 'hiku', kind: 'error', body: HIKU_TEXT.wentWrong });
    expect(rt!.routes.hasSession(turnId)).toBe(false);
  });

  it('the sweep tick closes a lapsed turn with a notice', async () => {
    let now = Date.parse('2026-12-14T08:00:00Z');
    const mem = new MemoryHikuStore(() => now);
    rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), makeDriver: () => new ScriptedDriver([]), machineId: 'm-1', clock: () => now, log: vi.fn() });
    const c = mem.addConversation({ ownerId: USER_ID });
    await rt!.engine.enqueue({ conversationId: c.id, userId: USER_ID, trigger: 'message' });
    now += 10 * 60 * 1000;
    expect(await rt!.sweepOnce()).toBe(true);
    expect(mem.messagesOf(c.id).at(-1)).toMatchObject({ kind: 'notice', body: HIKU_TEXT.interrupted });
  });
});

describe('helpers', () => {
  it('visibility: on, pilot, interviewer or admin, never a shared viewer or a viewer', () => {
    const cfg = hikuTestConfig({ HIKU_PILOT_USER_IDS: USER_ID });
    expect(hikuVisibleFor(cfg, { id: USER_ID, email: null, appRole: 'interviewer' })).toBe(true);
    expect(hikuVisibleFor(cfg, { id: USER_ID, email: null, appRole: 'viewer' })).toBe(false);
    expect(hikuVisibleFor(cfg, { id: USER_ID, email: null, appRole: 'admin', shared: true })).toBe(false);
    expect(hikuVisibleFor(cfg, { id: '22222222-2222-4222-8222-222222222222', email: null, appRole: 'admin' })).toBe(false);
    expect(hikuVisibleFor(hikuTestConfig({ HIKU_ENABLED: 'false' }), { id: USER_ID, email: null, appRole: 'admin' })).toBe(false);
    expect(hikuVisibleFor(cfg, null)).toBe(false);
  });

  it('first name only, from the e-mail local part', () => {
    expect(firstNameFromEmail(`dana.tester${AT}dexity.com`)).toBe('Dana');
    expect(firstNameFromEmail(`RAVI_K${AT}x.com`)).toBe('Ravi');
    expect(firstNameFromEmail(`1234${AT}x.com`)).toBe('there');
    expect(firstNameFromEmail(null)).toBe('there');
  });

  it('machine id: the Fly machine id when valid, else random per process', () => {
    expect(hikuMachineId({ FLY_MACHINE_ID: '148e21a7c45d89' })).toBe('148e21a7c45d89');
    expect(hikuMachineId({ FLY_MACHINE_ID: 'bad id!' })).toMatch(/^local-/);
    expect(hikuMachineId({})).not.toBe(hikuMachineId({}));
  });
});

describe('configuration surface', () => {
  const configSource = readFileSync(here('../config.ts'), 'utf8');
  const runtimeSource = readFileSync(here('../runtime.ts'), 'utf8');
  const configNames = [...new Set([...configSource.matchAll(/'(HIKU_[A-Z_]+)'/g)].map((m) => m[1]))].sort();

  it('every variable config.ts reads is listed for the env-contract checker', () => {
    const listed = [...new Set([...runtimeSource.matchAll(/process\.env\.(HIKU_[A-Z_]+)/g)].map((m) => m[1]))].sort();
    expect(configNames.length).toBeGreaterThanOrEqual(42);
    expect(listed).toEqual(configNames);
  });

  it('every variable is declared in the schema and the example, defaults off and safe', () => {
    const schema = JSON.parse(readFileSync(here('../../../../../../config/environment.schema.json'), 'utf8')) as { components: { api: { variables: Record<string, { secret: boolean }> } } };
    const example = readFileSync(here('../../../../.env.example'), 'utf8');
    for (const name of [...configNames, 'FLY_MACHINE_ID']) {
      expect(schema.components.api.variables[name], name).toBeDefined();
      expect(example, name).toMatch(new RegExp(`^${name}=`, 'm'));
    }
    expect(example).toMatch(/^HIKU_ENABLED=false$/m);
    expect(example).toMatch(/^HIKU_PILOT_USER_IDS=$/m);
    expect(example).toMatch(/^HIKU_BRAIN_SECRET=replace_me$/m);
    for (const sw of ['WRITES', 'LIVE_EDITS', 'ASHBY_GO_LIVE', 'LEXY_GO_LIVE', 'TEST_CALLS', 'DIALLER_CONTROL', 'DIALLER_RESUME']) {
      expect(example).toMatch(new RegExp(`^HIKU_${sw}_ENABLED=false$`, 'm'));
    }
    expect(schema.components.api.variables.HIKU_BRAIN_SECRET.secret).toBe(true);
  });

  it('fly.toml declares no Hiku variable (dark features stay out of [env])', () => {
    expect(readFileSync(here('../../../../fly.toml'), 'utf8')).not.toMatch(/HIKU_/);
  });
});

describe('the build copies the system prompt next to the compiled code (R37)', () => {
  it('copy-parser-assets puts prompt/system.md where render.js looks for it', async () => {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const mod = (await import(pathToFileURL(join(root, 'scripts', 'copy-parser-assets.mjs')).href)) as {
      PARSER_ASSETS: readonly string[];
      copyParserAssets: (root: string, out?: string) => Promise<void>;
    };
    expect(mod.PARSER_ASSETS).toContain('src/lib/hiku/prompt/system.md');
    const out = mkdtempSync(join(tmpdir(), 'hiku-dist-'));
    try {
      await mod.copyParserAssets(root, out);
      // dist/src/lib/hiku/render.js resolves './prompt/system.md' to this file.
      const compiledRender = pathToFileURL(join(out, 'src', 'lib', 'hiku', 'render.js'));
      const copied = loadSystemPromptText(new URL('./prompt/system.md', compiledRender));
      expect(copied).toBe(loadSystemPromptText());
      expect(readFileSync(join(out, 'src', 'lib', 'resume-parser-child.mjs'), 'utf8').length).toBeGreaterThan(0);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
