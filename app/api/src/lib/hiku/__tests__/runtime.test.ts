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
import { ScriptedDriver, type ScriptedOutcome } from '../scripted-driver.js';
import { HIKU_SWEEP_STEPS_MS } from '../sweeper.js';
import { hikuTestConfig, reply, USER_ID } from './helpers.js';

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

  it('builds one engine with the nine read tools, calc.compute, the seven S6 setup tools and the eight S8 go-live tools, the three R68 candidate reads, the unconfigured driver without a brain, and a stopped sweeper', () => {
    const mem = new MemoryHikuStore();
    const log = vi.fn();
    rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), machineId: 'm-1', log });
    expect(rt).not.toBeNull();
    // S7: plus the ten monitoring reads and the five report tools (on `reports`, off by default); S10: the two dialler tools.
    // M047 reads: db.schema, db.query (on `db_query`) and ashby.read (on `ashby_read`), both off by default.
    // M047 slice M: plus attention.today, memory.propose and agents_mine.propose.
    // R71: plus ashby.add_note and ashby.move_stage (on `ashby_write`, off), ashby.email_draft and changes.list.
    // Calibration slice 1: plus job.pipeline.
    // Candidate buckets: plus bucket.list, bucket.create and bucket.add_candidates.
    // Ready-made reports: plus report.daily_funnel (on `reports`, admin).
    expect(rt!.registry.size).toBe(60);
    expect(rt!.registry.get('report.daily_funnel')?.class).toBe('read');
    expect(rt!.registry.get('job.pipeline')?.class).toBe('read');
    expect(rt!.registry.get('candidates.search')?.class).toBe('read');
    expect(rt!.registry.get('candidate.transcript')?.roles).toEqual(['admin']);
    expect(rt!.registry.get('db.query')?.roles).toEqual(['admin']);
    expect(rt!.registry.get('candidate.brief')?.class).toBe('read');
    expect(rt!.registry.get('report.funnel')?.capability).toBe('reports');
    expect(rt!.config.capabilities.reports).toBe(false);
    expect(rt!.config.digestEnabled).toBe(false);
    // S8: the live go-live tools are registered but switched off by default (R3, R4).
    expect(rt!.registry.get('ashby.enable_mapping')?.class).toBe('live');
    expect(rt!.config.capabilities.ashby_go_live).toBe(false);
    expect(rt!.config.capabilities.lexy_go_live).toBe(false);
    // S6: the draft tools are registered (the catalogue is the same for everyone) but switched off by default.
    expect(rt!.registry.get('agents.create_draft')?.class).toBe('draft');
    expect(rt!.config.capabilities.writes).toBe(false);
    expect(rt!.registry.get('calc.compute')?.class).toBe('read');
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

describe('the token lives exactly as long as the turn on this machine', () => {
  let rt: HikuRuntimeHandle | null = null;
  afterEach(async () => { await rt?.stop(); rt = null; });

  async function start(outcomes: ScriptedOutcome[], timing = { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 }) {
    const mem = new MemoryHikuStore();
    rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: '*' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), makeDriver: () => new ScriptedDriver(outcomes), machineId: 'm-1', engineTiming: timing, log: vi.fn() });
    const c = mem.addConversation({ ownerId: USER_ID });
    await mem.appendMessage({ conversationId: c.id, author: 'user', kind: 'text', body: 'hi', clientMessageId: '33333333-3333-4333-8333-333333333333' });
    const q = await rt!.engine.enqueue({ conversationId: c.id, userId: USER_ID, trigger: 'message' });
    const turnId = (q as { turnId: string }).turnId;
    const done = rt!.startTurn({ turnId, conversationId: c.id, user: { id: USER_ID, role: 'admin', firstName: 'Dana' }, session: { token: 'tok-value', userId: USER_ID, clientIp: null }, progress: null });
    return { mem, turnId, done };
  }

  it('a turn that ends normally', async () => {
    const { turnId, done } = await start([reply('Hello.')]);
    expect(rt!.routes.hasSession(turnId)).toBe(true);
    await done;
    expect(rt!.routes.hasSession(turnId)).toBe(false);
  });

  it('a cancelled turn', async () => {
    const { mem, turnId, done } = await start([{ hang: true }]);
    await vi.waitFor(async () => expect((await mem.getTurn(turnId))?.state).toBe('running'));
    expect(rt!.routes.hasSession(turnId)).toBe(true);
    await rt!.engine.cancel(turnId);
    await done;
    expect((await mem.getTurn(turnId))?.state).toBe('cancelled');
    expect(rt!.routes.hasSession(turnId)).toBe(false);
  });

  it('a turn that loses its lease', async () => {
    const { mem, turnId, done } = await start([{ hang: true }], { renewEveryMs: 30, claimRetryMs: 10, cancelPollMs: 0, renewTimeoutMs: 20 } as never);
    await vi.waitFor(async () => expect((await mem.getTurn(turnId))?.state).toBe('running'));
    expect(rt!.routes.hasSession(turnId)).toBe(true);
    mem.renewFails = Number.POSITIVE_INFINITY;
    await done;
    expect((await mem.getTurn(turnId))?.state).toBe('running'); // R29: nothing written after the loss
    expect(rt!.routes.hasSession(turnId)).toBe(false);
  });
});

describe('the sweep cadence backs off when idle and comes back on activity', () => {
  it('30 s to start, then 60 s, 120 s, 240 s and 270 s while empty; a tick with nothing due makes no database call; activity and a non-empty sweep reset it', async () => {
    let now = Date.parse('2026-12-14T08:00:00Z');
    const mem = new MemoryHikuStore(() => now);
    const sweeps = vi.spyOn(mem, 'interruptLapsedTurns');
    const rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), makeDriver: () => new ScriptedDriver([]), machineId: 'm-1', clock: () => now, log: vi.fn() })!;
    try {
      const sweptAt: number[] = [];
      const t0 = now;
      // Tick every 15 s (the scheduler's fastest jittered tick) for 20 minutes.
      for (let t = 0; t <= 20 * 60_000; t += 15_000) {
        now = t0 + t;
        const before = sweeps.mock.calls.length;
        await rt.sweepTick();
        if (sweeps.mock.calls.length > before) sweptAt.push(t);
      }
      const gaps = sweptAt.slice(1).map((t, i) => t - sweptAt[i]);
      // After each empty sweep the gap grows: 60 s, 120 s, 240 s, then 270 s at most.
      expect(gaps.slice(0, 5)).toEqual([60_000, 120_000, 240_000, 270_000, 270_000]);
      expect(Math.max(...gaps)).toBe(HIKU_SWEEP_STEPS_MS.at(-1));
      // Worst case between sweeps, with a 30 s tick: 270 s + 30 s = 5 minutes.
      expect(HIKU_SWEEP_STEPS_MS.at(-1)! + 30_000).toBeLessThanOrEqual(5 * 60_000);
      expect(rt.sweepCadence.intervalMs()).toBe(270_000);

      // Activity on this process (a turn queued) brings it back to 30 s after the last sweep.
      const last = sweptAt.at(-1)!;
      const c = mem.addConversation({ ownerId: USER_ID });
      now = t0 + last + 15_000;
      await rt.engine.enqueue({ conversationId: c.id, userId: USER_ID, trigger: 'message' });
      expect(rt.sweepCadence.intervalMs()).toBe(30_000);
      await rt.sweepTick();
      const atActivity = sweeps.mock.calls.length;
      now = t0 + last + 30_000;
      await rt.sweepTick();
      expect(sweeps.mock.calls.length).toBe(atActivity + 1);

      // A sweep that changed something keeps it at 30 s: the queued turn's lease lapses and is swept.
      now += 10 * 60_000;
      await rt.sweepTick();
      expect(mem.messagesOf(c.id).at(-1)).toMatchObject({ body: HIKU_TEXT.interrupted });
      expect(rt.sweepCadence.intervalMs()).toBe(30_000);
    } finally {
      await rt.stop();
    }
  });

  it('a failed sweep keeps the current step', async () => {
    let now = 0;
    const mem = new MemoryHikuStore(() => now);
    const rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), makeDriver: () => new ScriptedDriver([]), machineId: 'm-1', clock: () => now, log: vi.fn() })!;
    await rt.sweepOnce();
    expect(rt.sweepCadence.intervalMs()).toBe(60_000);
    vi.spyOn(mem, 'interruptLapsedTurns').mockRejectedValueOnce(new Error('db down'));
    now += 60_000;
    await rt.sweepOnce();
    expect(rt.sweepCadence.intervalMs()).toBe(60_000);
    await rt.stop();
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
