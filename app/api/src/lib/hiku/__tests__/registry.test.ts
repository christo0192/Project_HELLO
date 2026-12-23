import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { canonicalHash, canonicalJson } from '../canonical.js';
import { MemoryHikuStore } from '../memory-store.js';
import {
  executeToolCall,
  HikuToolRegistry,
  HikuTurnToolLimits,
  type HikuToolAccess,
  type HikuToolDefinition,
} from '../tools/registry.js';
import { fakeTools, hikuTestConfig, MAPPING_ID, newToolState, USER_ID, viewerOnlyRead } from './helpers.js';

const AT = String.fromCharCode(64);
const allOn = hikuTestConfig({ HIKU_WRITES_ENABLED: 'true', HIKU_ASHBY_GO_LIVE_ENABLED: 'true' }).capabilities;
const admin: HikuToolAccess = { role: 'admin', capabilities: allOn };
const interviewer: HikuToolAccess = { role: 'interviewer', capabilities: allOn };
const viewer: HikuToolAccess = { role: 'viewer', capabilities: allOn };

describe('HikuToolRegistry: definitions', () => {
  const base = fakeTools(newToolState())[0];
  const refuse: Array<[string, Partial<HikuToolDefinition>, string]> = [
    ['an at sign in the name', { name: `test.a${AT}b` }, 'hiku_tool_name_invalid'],
    ['a path-like name', { name: '../etc' }, 'hiku_tool_name_invalid'],
    ['a non-strict schema', { input: z.object({}) }, 'hiku_tool_schema_not_strict'],
    ['a non-object schema', { input: z.string() as never }, 'hiku_tool_schema_not_strict'],
    ['no roles', { roles: [] }, 'hiku_tool_roles_missing'],
    ['a read tool on a write switch', { capability: 'writes' }, 'hiku_tool_read_capability'],
    ['an at sign in the description', { description: `mail ${AT} me` }, 'hiku_tool_description_invalid'],
  ];
  it.each(refuse)('refuses %s', (_n, patch, code) => {
    expect(() => new HikuToolRegistry([{ ...base, ...patch } as HikuToolDefinition])).toThrow(code);
  });

  it('refuses duplicates, live tools without preview or material fields, and writes on the reads switch', () => {
    const tools = fakeTools(newToolState());
    const live = tools.find((t) => t.name === 'test.go_live') as HikuToolDefinition;
    const draft = tools.find((t) => t.name === 'test.save_draft') as HikuToolDefinition;
    expect(() => new HikuToolRegistry([base, base])).toThrow('hiku_tool_duplicate');
    expect(() => new HikuToolRegistry([{ ...live, preview: undefined } as unknown as HikuToolDefinition])).toThrow('hiku_tool_live_without_preview');
    expect(() => new HikuToolRegistry([{ ...live, materialFields: [] } as HikuToolDefinition])).toThrow('hiku_tool_live_without_material');
    expect(() => new HikuToolRegistry([{ ...draft, capability: 'reads' } as HikuToolDefinition])).toThrow('hiku_tool_write_on_reads_switch');
  });

  it('a tool registered later for an admin alone is an interviewer\'s too; one for viewers alone is nobody else\'s', () => {
    const state = newToolState();
    const later = { ...fakeTools(state)[2], name: 'test.added_later' } as HikuToolDefinition;
    expect(later.roles).toEqual(['admin']);
    const registry = new HikuToolRegistry([later, viewerOnlyRead(state)]);
    expect(registry.enabledFor(admin)).toEqual(['test.added_later']);
    expect(registry.enabledFor(interviewer)).toEqual(['test.added_later']);
    expect(registry.enabledFor(viewer)).toEqual(['test.viewer_read']);
    expect(registry.check({ tool: 'test.added_later', args: {} }, viewer)).toMatchObject({ ok: false, code: 'role_not_allowed' });
    expect(registry.check({ tool: 'test.viewer_read', args: {} }, interviewer)).toMatchObject({ ok: false, code: 'role_not_allowed' });
  });

  it('enabledFor: role allowed and switch on', () => {
    const registry = new HikuToolRegistry(fakeTools(newToolState()));
    expect(registry.enabledFor(admin)).toContain('test.admin_read');
    expect(registry.enabledFor(admin)).toContain('test.go_live');
    expect(registry.enabledFor(admin)).not.toContain('test.pause_calls'); // dialler_control off
    // M056: an interviewer has every tool an admin has, by class (roles: ['admin'] is enough), and a viewer none.
    expect(registry.enabledFor(interviewer)).toEqual(registry.enabledFor(admin));
    expect(registry.enabledFor(viewer)).toEqual([]);
    const readsOnly = hikuTestConfig().capabilities;
    expect(registry.enabledFor({ role: 'admin', capabilities: readsOnly }).every((n) => !['test.save_draft', 'test.go_live'].includes(n))).toBe(true);
  });
});

describe('HikuToolRegistry.check: order of refusals', () => {
  const registry = new HikuToolRegistry(fakeTools(newToolState()));
  it('unknown, then role, then switch, then schema', () => {
    expect(registry.check({ tool: 'shell.exec', args: {} }, admin)).toMatchObject({ ok: false, code: 'unknown_tool' });
    expect(registry.check({ tool: '__proto__', args: {} }, admin)).toMatchObject({ ok: false, code: 'unknown_tool' });
    expect(registry.check({ tool: 'constructor', args: {} }, admin)).toMatchObject({ ok: false, code: 'unknown_tool' });
    // Role is checked before the schema: a viewer with bad args still gets role_not_allowed.
    expect(registry.check({ tool: 'test.admin_read', args: { bogus: 1 } }, viewer)).toMatchObject({ ok: false, code: 'role_not_allowed' });
    expect(registry.check({ tool: 'test.admin_read', args: { bogus: 1 } }, interviewer)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'test.admin_read', args: {} }, interviewer)).toMatchObject({ ok: true });
    expect(registry.check({ tool: 'test.pause_calls', args: { bogus: 1 } }, admin)).toMatchObject({ ok: false, code: 'switched_off' });
    expect(registry.check({ tool: 'test.save_draft', args: { title: 'x', extra: 1 } }, admin)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'test.go_live', args: { mapping_id: 'not-a-uuid' } }, admin)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'test.save_draft', args: { title: 'ok' } }, admin)).toMatchObject({ ok: true });
  });
});

describe('HikuTurnToolLimits (design 2.1, R17)', () => {
  it('3 per step, 6 per turn, 2 live proposals', () => {
    const limits = new HikuTurnToolLimits({ toolCallsPerStep: 3, toolCallsPerTurn: 6, liveProposalsPerTurn: 2 });
    limits.startStep();
    expect([limits.admit('read'), limits.admit('read'), limits.admit('read'), limits.admit('read')]).toEqual([null, null, null, 'step_tool_limit']);
    limits.startStep();
    // The refused fourth call still counts toward the turn: 4 so far, so the 7th call is over.
    expect([limits.admit('read'), limits.admit('read'), limits.admit('read')]).toEqual([null, null, 'turn_tool_limit']);
    const live = new HikuTurnToolLimits({ toolCallsPerStep: 3, toolCallsPerTurn: 6, liveProposalsPerTurn: 2 });
    live.startStep();
    expect([live.admit('live'), live.admit('live'), live.admit('live')]).toEqual([null, null, 'live_limit']);
  });
});

describe('executeToolCall: recording, shaping, idempotency', () => {
  function run(call: { tool: string; args: unknown }, opts: { access?: HikuToolAccess; step?: number; idx?: number; store?: MemoryHikuStore; state?: ReturnType<typeof newToolState> } = {}) {
    const state = opts.state ?? newToolState();
    const store = opts.store ?? new MemoryHikuStore();
    const registry = new HikuToolRegistry(fakeTools(state));
    const limits = new HikuTurnToolLimits({ toolCallsPerStep: 3, toolCallsPerTurn: 6, liveProposalsPerTurn: 2 });
    limits.startStep();
    let n = 0;
    const promise = executeToolCall({
      registry,
      limits,
      recorder: store,
      access: opts.access ?? admin,
      call,
      ctx: { userId: USER_ID, role: (opts.access ?? admin).role, conversationId: 'conv', turnId: 'turn-1', step: opts.step ?? 1, idx: opts.idx ?? 0, signal: new AbortController().signal },
      newId: () => `00000000-0000-4000-8000-00000000000${(n += 1)}`,
    });
    return { promise, store, state };
  }

  it('a read runs its handler, the shaper allow-lists, and one row is recorded ok', async () => {
    const { promise, store, state } = run({ tool: 'test.read_agents', args: {} });
    const outcome = await promise;
    expect(outcome).toMatchObject({ kind: 'ok', cls: 'read', label: 'Reading the agents', result: { data: { agents: [{ id: 'r1', title: 'Data Analyst' }] } } });
    expect(JSON.stringify(outcome)).not.toContain('example.test');
    expect(JSON.stringify(outcome)).not.toContain('5550000000');
    expect(state.readCalls).toBe(1);
    expect(store.toolCalls).toHaveLength(1);
    expect(store.toolCalls[0]).toMatchObject({ state: 'ok', class: 'read', httpStatus: 200, label: 'Reading the agents' });
    expect(store.toolCalls[0].resultSummary).toEqual({ agents: [{ id: 'r1', title: 'Data Analyst' }] });
  });

  it('refusals are recorded and no handler runs', async () => {
    for (const [call, code, access] of [
      [{ tool: 'nope.tool', args: {} }, 'unknown_tool', admin],
      [{ tool: 'test.admin_read', args: {} }, 'role_not_allowed', viewer],
      [{ tool: 'test.pause_calls', args: {} }, 'switched_off', admin],
      [{ tool: 'test.read_agents', args: { limit: 'all' } }, 'invalid_args', admin],
    ] as const) {
      const { promise, store, state } = run(call, { access });
      expect(await promise).toMatchObject({ kind: 'refused', code });
      expect(state.readCalls + state.liveHandlerCalls + state.livePreviewCalls).toBe(0);
      expect(store.toolCalls[0]).toMatchObject({ state: 'refused', refusalCode: code });
    }
  });

  it('an unknown tool is stored with a null class and no label', async () => {
    const { promise, store } = run({ tool: 'shell.exec', args: { cmd: 'whoami' } });
    await promise;
    expect(store.toolCalls[0]).toMatchObject({ tool: 'shell.exec', class: null, label: null, state: 'refused' });
  });

  it('a live tool never runs its handler: it returns a proposal with canonical args and hashes', async () => {
    const { promise, store, state } = run({ tool: 'test.go_live', args: { mapping_id: MAPPING_ID } });
    const outcome = await promise;
    expect(outcome.kind).toBe('live_proposal');
    if (outcome.kind !== 'live_proposal') return;
    expect(state.liveHandlerCalls).toBe(0);
    expect(state.livePreviewCalls).toBe(1);
    expect(outcome.args).toEqual({ mapping_id: MAPPING_ID });
    expect(outcome.argsHash).toBe(canonicalHash({ mapping_id: MAPPING_ID }));
    expect(outcome.previewHash).toBe(canonicalHash(outcome.preview));
    expect(outcome.material).toEqual({ would_admit: 0 });
    expect(store.toolCalls[0].state).toBe('executing'); // the engine finishes it as pending_confirmation
  });

  it('args are stored redacted (sensitive keys dropped) and hashed unredacted', async () => {
    const store = new MemoryHikuStore();
    const registry = new HikuToolRegistry([
      {
        ...fakeTools(newToolState())[0],
        name: 'test.with_secret',
        input: z.object({ title: z.string(), password: z.string() }).strict(),
      },
    ]);
    const limits = new HikuTurnToolLimits({ toolCallsPerStep: 3, toolCallsPerTurn: 6, liveProposalsPerTurn: 2 });
    limits.startStep();
    await executeToolCall({
      registry, limits, recorder: store, access: admin,
      call: { tool: 'test.with_secret', args: { title: 'x', password: 'hunter-two' } },
      ctx: { userId: USER_ID, role: 'admin', conversationId: 'c', turnId: 't', step: 1, idx: 0, signal: new AbortController().signal },
      newId: () => '00000000-0000-4000-8000-000000000001',
    });
    expect(store.toolCalls[0].args).toEqual({ title: 'x' });
    expect(store.toolCalls[0].argsHash).toBe(canonicalHash({ title: 'x', password: 'hunter-two' }));
  });

  it('idempotent by (turn, step, idx): a repeat never runs the handler twice', async () => {
    const store = new MemoryHikuStore();
    const state = newToolState();
    const first = await run({ tool: 'test.save_draft', args: { title: 'A' } }, { store, state }).promise;
    const again = await run({ tool: 'test.save_draft', args: { title: 'A' } }, { store, state }).promise;
    expect(first.kind).toBe('ok');
    expect(again.kind).toBe('ok');
    expect(state.draftCalls).toBe(1);
    expect(store.toolCalls).toHaveLength(1);
  });

  it('a repeat of a call left executing (a crash) becomes unknown_outcome and is not run', async () => {
    const store = new MemoryHikuStore();
    await store.insertToolCall({
      id: '00000000-0000-4000-8000-0000000000aa', turnId: 'turn-1', conversationId: 'conv', userId: USER_ID, step: 1, idx: 0,
      tool: 'test.save_draft', class: 'draft', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'x',
    });
    const state = newToolState();
    const outcome = await run({ tool: 'test.save_draft', args: { title: 'A' } }, { store, state }).promise;
    expect(outcome.kind).toBe('unknown_outcome');
    expect(state.draftCalls).toBe(0);
    expect(store.toolCalls[0].state).toBe('unknown_outcome');
  });

  it('a handler that throws or a shaper that returns junk is a failed call, not a crash', async () => {
    const store = new MemoryHikuStore();
    const base = fakeTools(newToolState())[0];
    const registry = new HikuToolRegistry([
      { ...base, name: 'test.throws', handler: async () => { throw new Error('boom secret detail'); } },
      { ...base, name: 'test.junk', shaper: () => ({ data: null as unknown as Record<string, unknown> }) },
    ]);
    const limits = new HikuTurnToolLimits({ toolCallsPerStep: 3, toolCallsPerTurn: 6, liveProposalsPerTurn: 2 });
    limits.startStep();
    const ctx = { userId: USER_ID, role: 'admin' as const, conversationId: 'c', turnId: 't', step: 1, signal: new AbortController().signal };
    let n = 0;
    const newId = () => `00000000-0000-4000-8000-00000000000${(n += 1)}`;
    const a = await executeToolCall({ registry, limits, recorder: store, access: admin, call: { tool: 'test.throws', args: {} }, ctx: { ...ctx, idx: 0 }, newId });
    const b = await executeToolCall({ registry, limits, recorder: store, access: admin, call: { tool: 'test.junk', args: {} }, ctx: { ...ctx, idx: 1 }, newId });
    expect(a).toMatchObject({ kind: 'failed', code: 'handler_error' });
    expect(b).toMatchObject({ kind: 'failed', code: 'shaper_error' });
    expect(JSON.stringify(store.toolCalls)).not.toContain('boom secret detail');
  });
});

describe('canonical JSON', () => {
  it('sorts keys at every depth and treats __proto__ as a plain key', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
    const parsed = JSON.parse('{"__proto__":{"admin":true},"z":1}');
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"admin":true},"z":1}');
    expect(canonicalHash({ a: 1, b: 2 })).toBe(canonicalHash({ b: 2, a: 1 }));
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
  });
});
