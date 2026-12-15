/**
 * Rulings R45, R63 and R65: once a confirmed live action's handler may have run, no error path answers
 * an error or records `failed`. A throw while recording the outcome (the tool call, the action), while
 * starting the confirmation turn, or in the read-back answers 200 `unknown` with the tool's own unknown
 * sentence (or `executed` when the outcome is already recorded, or the read-back verified it), leaves
 * the action for reconcile to settle by read-back (never re-executed), and is logged with its code
 * only. Before the handler may have run, a throw still means nothing was sent. The same class of fault
 * in the decline path, in reconcile itself, and after a draft tool's write.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { confirmAction, declineAction, reconcileConfirmedActions, resetReconcileBackoff, type HikuActionUser } from '../confirm.js';
import { HIKU_GUARD_TEXT } from '../messages.js';
import { executeToolCall, HikuToolRegistry, HikuTurnToolLimits, type HikuToolDefinition, type HikuToolRecorder } from '../tools/registry.js';
import { HikuStoreError } from '../store.js';
import { fakeTools, MAPPING_ID, reply, setup, USER_ID, type SetupOptions } from './helpers.js';

const ENABLE = { tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } };
const RECONCILE_TURN = '55555555-5555-4555-8555-555555555555';
const UNKNOWN = HIKU_GUARD_TEXT.outcomeUnknown;

async function withCard(options: Pick<SetupOptions, 'tools'> = {}) {
  const t = setup({ outcomes: [reply('Here is the card for the Data Analyst job.', { tool_calls: [ENABLE] })], ...options });
  const outcome = await t.send('put the data analyst job live');
  expect(outcome.state).toBe('awaiting_confirmation');
  const action = t.store.pendingActions.at(-1);
  if (!action) throw new Error('no card');
  const user: HikuActionUser = t.user;
  return { t, action, user };
}

function logSpy() {
  const lines: Array<[string, Record<string, unknown>]> = [];
  return { lines, log: (event: string, fields: Record<string, unknown>) => void lines.push([event, fields]) };
}

const row = (t: ReturnType<typeof setup>, id: string) => t.store.pendingActions.find((p) => p.id === id)!;

beforeEach(() => resetReconcileBackoff());

describe('after the handler may have run: never an error, never "failed" (R45, R63, R65)', () => {
  it('recording the tool call throws: 200 executed (the action itself was recorded), logged with its code only', async () => {
    const { t, action, user } = await withCard();
    t.store.failOn.add('tool_call_finish');
    const spy = logSpy();
    t.driver.push(reply('Done.'));
    const result = await confirmAction(t.actionDeps({ log: spy.log as never }), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'executed' });
    expect(row(t, action.id)).toMatchObject({ state: 'executed' });
    expect(t.toolState.world.enableCalls).toBe(1);
    expect(spy.lines).toEqual([['after_run_error', { code: 'hiku_store_tool_call_finish' }]]);
  });

  it('recording the action throws, the read-back verified it: 200 executed; the row is left for reconcile, which settles it by read-back without running it again', async () => {
    const { t, action, user } = await withCard();
    t.store.failOn.add('pending_finish');
    const spy = logSpy();
    t.driver.push(reply('Done.'));
    const result = await confirmAction(t.actionDeps({ log: spy.log as never }), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'executed' });
    if (result.ok) expect(result.verification?.status).toBe('verified');
    expect(row(t, action.id)).toMatchObject({ state: 'confirmed', result: null });
    expect(spy.lines).toContainEqual(['after_run_error', { code: 'hiku_store_pending_finish' }]);
    t.store.failOn.delete('pending_finish');
    const settled = await reconcileConfirmedActions(t.actionDeps(), { conversationId: action.conversationId, user, turnId: RECONCILE_TURN });
    expect(settled).toMatchObject([{ actionId: action.id, status: 'executed' }]);
    expect(row(t, action.id)).toMatchObject({ state: 'executed' });
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('recording the action throws and the read-back did not answer: 200 unknown with the unknown sentence, nothing recorded failed', async () => {
    const { t, action, user } = await withCard();
    t.store.failOn.add('pending_finish');
    t.toolState.world.verifyMode = 'unavailable';
    t.driver.push(reply('Not sure yet.'));
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'unknown', code: 'outcome_unknown', notice: UNKNOWN });
    if (result.ok) await result.turn;
    expect(row(t, action.id)).toMatchObject({ state: 'confirmed', result: null });
    expect(t.hikuMessages().map((m) => m.body)).toContain(UNKNOWN);
  });

  it('starting the confirmation turn throws after a recorded success: 200 executed, the verification sentence still posted', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.verifyMode = 'pending';
    const spy = logSpy();
    const deps = t.actionDeps({ log: spy.log as never, startTurn: () => { throw new Error('turn runner down'); } });
    const result = await confirmAction(deps, { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'executed', confirmationTurnId: null });
    expect(row(t, action.id)).toMatchObject({ state: 'executed' });
    expect(spy.lines).toEqual([['after_run_error', { code: 'error' }]]);
    // The read-back's own sentence (pending) reaches the chat although no turn runs.
    expect(t.hikuMessages().some((m) => m.kind === 'notice' && /still being worked out/.test(m.body ?? ''))).toBe(true);
  });

  it('starting the confirmation turn throws on an unknown outcome: 200 unknown, the unknown sentence posted directly', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'apply_then_throw';
    const deps = t.actionDeps({ startTurn: () => { throw new Error('turn runner down'); } });
    const result = await confirmAction(deps, { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'unknown', notice: UNKNOWN });
    expect(row(t, action.id)).toMatchObject({ state: 'confirmed', result: null });
    expect(t.hikuMessages().map((m) => m.body)).toContain(UNKNOWN);
  });

  it('the read-back step throws: 200 unknown, nothing recorded, reconcile settles it later', async () => {
    const { t, action, user } = await withCard();
    const def = t.registry.get('test.enable_mapping') as HikuToolDefinition & { verify: Record<string, unknown> };
    const spec = def.verify;
    const original = Object.getOwnPropertyDescriptor(spec, 'mismatchTemplate');
    Object.defineProperty(spec, 'mismatchTemplate', { configurable: true, get() { throw new Error('read-back broke'); } });
    try {
      t.driver.push(reply('Not sure yet.'));
      const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
      expect(result).toMatchObject({ ok: true, http: 200, status: 'unknown', notice: UNKNOWN });
      expect(row(t, action.id)).toMatchObject({ state: 'confirmed', result: null });
    } finally {
      if (original) Object.defineProperty(spec, 'mismatchTemplate', original);
      else delete (spec as Record<string, unknown>).mismatchTemplate;
    }
    const settled = await reconcileConfirmedActions(t.actionDeps(), { conversationId: action.conversationId, user, turnId: RECONCILE_TURN });
    expect(settled).toMatchObject([{ status: 'executed' }]);
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('a definite failure whose recording throws: 200 unknown (never failed on our word), reconcile reads back not applied', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'fail';
    t.store.failOn.add('pending_finish');
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'unknown' });
    expect(row(t, action.id)).toMatchObject({ state: 'confirmed', result: null });
    t.store.failOn.delete('pending_finish');
    const settled = await reconcileConfirmedActions(t.actionDeps(), { conversationId: action.conversationId, user, turnId: RECONCILE_TURN });
    expect(settled).toMatchObject([{ status: 'failed' }]);
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it("a tool's own unknown sentence is used (the halt's)", async () => {
    const own = 'Treat calls as still going out until Mission Control says otherwise.';
    const { t, action, user } = await withCard({
      tools: (state) => fakeTools(state).map((d) => (d.name === 'test.enable_mapping' ? ({ ...d, unknownNotice: own } as HikuToolDefinition) : d)),
    });
    t.store.failOn.add('pending_finish');
    t.toolState.world.verifyMode = 'unavailable';
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ status: 'unknown', notice: own });
  });
});

describe('before the handler may have run: a throw still means nothing was sent', () => {
  it.each([
    ['the halt read', 'runtime_read'],
    ['the unresolved-attempt read', 'pending_read'],
    ['the atomic claim', 'tool_call_claim'],
  ])('%s throws: the call rejects (the route answers 500) and the handler never ran', async (_name, op) => {
    const { t, action, user } = await withCard();
    t.store.failOn.add(op);
    await expect(confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).rejects.toThrow();
    expect(t.toolState.world.enableCalls).toBe(0);
  });
});

describe('the same class of fault elsewhere', () => {
  it('decline: once the decline is committed, a failed follow-up write still answers 200 declined', async () => {
    const { t, action, user } = await withCard();
    t.store.failOn.add('tool_call_finish');
    const result = await declineAction(t.actionDeps({ startTurn: () => { throw new Error('down'); } }), { actionId: action.id, user });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'declined' });
    expect(row(t, action.id).state).toBe('declined');
  });

  it('reconcile: a verified read-back whose recording throws reports executed and never throws; a store that cannot list answers nothing', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'apply_then_throw';
    await confirmAction(t.actionDeps({ startTurn: () => Promise.resolve() }), { actionId: action.id, user, previewHash: action.previewHash });
    t.store.failOn.add('pending_finish');
    const spy = logSpy();
    const settled = await reconcileConfirmedActions(t.actionDeps({ log: spy.log as never }), { conversationId: action.conversationId, user, turnId: RECONCILE_TURN });
    expect(settled).toMatchObject([{ actionId: action.id, status: 'executed' }]);
    expect(row(t, action.id)).toMatchObject({ state: 'confirmed', result: null });
    expect(spy.lines).toContainEqual(['after_run_error', { code: 'hiku_store_pending_finish' }]);
    t.store.failOn.add('pending_read');
    await expect(reconcileConfirmedActions(t.actionDeps(), { conversationId: action.conversationId, user, turnId: RECONCILE_TURN })).resolves.toEqual([]);
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('reconcile: a not-applied read-back whose recording throws stays open (unresolved), never reported failed on our word', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'transport_error';
    await confirmAction(t.actionDeps({ startTurn: () => Promise.resolve() }), { actionId: action.id, user, previewHash: action.previewHash });
    t.store.failOn.add('pending_finish');
    const settled = await reconcileConfirmedActions(t.actionDeps(), { conversationId: action.conversationId, user, turnId: RECONCILE_TURN });
    expect(settled).toMatchObject([{ actionId: action.id, status: 'unresolved' }]);
    expect(row(t, action.id)).toMatchObject({ state: 'confirmed', result: null });
  });

  it('reconcile: an action whose settling throws is skipped with a backoff; the next one is still settled', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'apply_then_throw';
    await confirmAction(t.actionDeps({ startTurn: () => Promise.resolve() }), { actionId: action.id, user, previewHash: action.previewHash });
    const spy = vi.spyOn(t.store, 'getPendingAction').mockRejectedValueOnce(new HikuStoreError('hiku_store_pending_read'));
    const log = logSpy();
    await expect(reconcileConfirmedActions(t.actionDeps({ log: log.log as never }), { conversationId: action.conversationId, user, turnId: RECONCILE_TURN })).resolves.toEqual([]);
    expect(log.lines).toContainEqual(['after_run_error', { code: 'hiku_store_pending_read' }]);
    spy.mockRestore();
    // Backed off: an immediate second pass leaves it alone; nothing was run again.
    expect(await reconcileConfirmedActions(t.actionDeps(), { conversationId: action.conversationId, user, turnId: RECONCILE_TURN })).toEqual([]);
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('decline: a failed read after the committed decline still answers 200 declined', async () => {
    const { t, action, user } = await withCard();
    vi.spyOn(t.store, 'getPendingAction').mockRejectedValue(new HikuStoreError('hiku_store_pending_read'));
    const result = await declineAction(t.actionDeps(), { actionId: action.id, user });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'declined', actionId: action.id });
    expect(row(t, action.id).state).toBe('declined');
  });

  it('a draft write that succeeded is reported as saved even when recording the call throws; an unknown write stays unknown', async () => {
    const draft = (status: 'ok' | 'unknown'): HikuToolDefinition => ({
      name: 'test.save_draft', class: 'draft', roles: ['admin'], capability: 'writes', description: 'Saves a test draft.',
      input: z.object({}).strict(), label: 'Saving the draft',
      handler: async () => (status === 'ok' ? { status: 'ok', raw: { id: 'd1' } } : { status: 'unknown', code: 'unknown_outcome' }),
      shaper: () => ({ data: { saved: true } }),
      verify: { name: 'the draft read-back', reads: 1, run: async () => [{ name: 'draft', outcome: 'ok' }] },
    });
    const recorder: HikuToolRecorder = {
      insertToolCall: async (r) => ({ inserted: true, row: { ...r, httpStatus: null, resultSummary: null, startedAt: 'now', finishedAt: null } }),
      finishToolCall: vi.fn(async () => { throw new HikuStoreError('hiku_store_tool_call_finish'); }),
      setToolCallVerification: vi.fn(async () => { throw new HikuStoreError('hiku_store_tool_call_verification'); }),
    };
    const run = (def: HikuToolDefinition) => executeToolCall({
      registry: new HikuToolRegistry([def]),
      limits: new HikuTurnToolLimits({ toolCallsPerStep: 3, toolCallsPerTurn: 6, liveProposalsPerTurn: 1 }),
      recorder,
      access: { role: 'admin', capabilities: { reads: true, writes: true } as never },
      call: { tool: 'test.save_draft', args: {} },
      ctx: { userId: USER_ID, role: 'admin', conversationId: 'c', turnId: 't', step: 1, idx: 0, signal: new AbortController().signal },
      newId: () => '55555555-5555-4555-8555-555555555556',
    });
    await expect(run(draft('ok'))).resolves.toMatchObject({ kind: 'ok', cls: 'draft' });
    await expect(run(draft('unknown'))).resolves.toMatchObject({ kind: 'unknown_outcome', cls: 'draft' });
    // A lost lease (any error that is not a store error) is still thrown (R29).
    recorder.finishToolCall = vi.fn(async () => { throw new Error('lease lost'); });
    await expect(run(draft('ok'))).rejects.toThrow('lease lost');
  });
});
