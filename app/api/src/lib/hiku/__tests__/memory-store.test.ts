import { describe, expect, it } from 'vitest';
import { HikuEventBus } from '../events.js';
import { MemoryHikuStore } from '../memory-store.js';
import { storableUtilization } from '../store.js';
import { sweepHiku } from '../sweeper.js';
import { HIKU_TEXT } from '../messages.js';
import { OTHER_USER_ID, USER_ID } from './helpers.js';

const T0 = Date.parse('2026-12-14T08:00:00Z');

function storeAt(t = T0) {
  let now = t;
  const store = new MemoryHikuStore(() => now);
  return { store, tick: (ms: number) => { now += ms; }, set: (ms: number) => { now = ms; } };
}

const enqueueInput = (turnId: string, conversationId: string, userId = USER_ID, machineId = 'm1') => ({
  turnId, conversationId, userId, trigger: 'message' as const, modelRequested: 'claude-opus-5-6', effortRequested: 'medium',
  promptSha: 'a'.repeat(64), machineId, leaseSeconds: 90, queueMax: 10, userQueuedMax: 1,
});
const claim = (turnId: string, machineId = 'm1') => ({ turnId, machineId, leaseSeconds: 90, globalMax: 2, userMax: 1 });

describe('MemoryHikuStore mirrors 0196', () => {
  it('messages: seq in order, idempotent client ids, archived chats refused, blank bodies refused', async () => {
    const { store } = storeAt();
    const c = store.addConversation({ ownerId: USER_ID });
    const a = await store.appendMessage({ conversationId: c.id, author: 'user', kind: 'text', body: 'hi', clientMessageId: 'cm-1' });
    const b = await store.appendMessage({ conversationId: c.id, author: 'user', kind: 'text', body: 'hi again', clientMessageId: 'cm-1' });
    const d = await store.appendMessage({ conversationId: c.id, author: 'hiku', kind: 'text', body: 'hello' });
    expect([a.seq, b.seq, d.seq]).toEqual([1, 1, 2]);
    expect(b.inserted).toBe(false);
    await expect(store.appendMessage({ conversationId: c.id, author: 'hiku', kind: 'text', body: '   ' })).rejects.toThrow();
    await expect(store.appendMessage({ conversationId: c.id, author: 'hiku', kind: 'card', body: null })).rejects.toThrow();
    const archived = store.addConversation({ ownerId: USER_ID, status: 'archived' });
    await expect(store.appendMessage({ conversationId: archived.id, author: 'user', kind: 'text', body: 'x' })).rejects.toThrow('hiku_conversation_archived');
  });

  it('enqueue: one active turn per chat, one queued per user, queue cap', async () => {
    const { store } = storeAt();
    const c1 = store.addConversation({ ownerId: USER_ID });
    const c2 = store.addConversation({ ownerId: USER_ID });
    expect(await store.enqueueTurn(enqueueInput('t1', c1.id))).toBe('queued');
    expect(await store.enqueueTurn(enqueueInput('t1', c1.id))).toBe('exists');
    expect(await store.enqueueTurn(enqueueInput('t2', c1.id))).toBe('busy_conversation');
    expect(await store.enqueueTurn(enqueueInput('t3', c2.id))).toBe('busy_user');
    const full = { ...enqueueInput('t4', store.addConversation({ ownerId: OTHER_USER_ID }).id, OTHER_USER_ID), queueMax: 1 };
    expect(await store.enqueueTurn(full)).toBe('queue_full');
  });

  it('claim: global and per-user limits over live leases, FIFO, owner machine only', async () => {
    const { store, tick } = storeAt();
    const users = ['u1', 'u2', 'u3'];
    const convs = users.map((u) => store.addConversation({ ownerId: u }));
    for (let i = 0; i < 3; i += 1) {
      expect(await store.enqueueTurn(enqueueInput(`t${i}`, convs[i].id, users[i]))).toBe('queued');
      tick(1);
    }
    expect(await store.claimTurnSlot(claim('t1'))).toBe('behind_queue');
    expect(await store.claimTurnSlot(claim('t0', 'other-machine'))).toBe('not_owner');
    expect(await store.claimTurnSlot(claim('t0'))).toBe('claimed');
    expect(await store.claimTurnSlot(claim('t0'))).toBe('claimed'); // repeat renews
    expect(await store.claimTurnSlot(claim('t1'))).toBe('claimed');
    expect(await store.claimTurnSlot(claim('t2'))).toBe('busy_global');
    expect(await store.queuePosition('t2')).toBe(1);
    // A finished turn frees its slot at once.
    await store.finishTurn({ turnId: 't0', machineId: 'm1', state: 'done', errorCode: null });
    expect(await store.claimTurnSlot(claim('t2'))).toBe('claimed');
    expect(await store.claimTurnSlot(claim('missing'))).toBe('not_found');
  });

  it('an expired lease frees the slot and a lapsed queued turn cannot be claimed', async () => {
    const { store, tick } = storeAt();
    const a = store.addConversation({ ownerId: 'u1' });
    const b = store.addConversation({ ownerId: 'u2' });
    await store.enqueueTurn(enqueueInput('ta', a.id, 'u1'));
    await store.enqueueTurn(enqueueInput('tb', b.id, 'u2'));
    expect(await store.claimTurnSlot({ ...claim('ta'), globalMax: 1 })).toBe('claimed');
    expect(await store.claimTurnSlot({ ...claim('tb'), globalMax: 1 })).toBe('busy_global');
    tick(91_000);
    expect(await store.claimTurnSlot({ ...claim('tb'), globalMax: 1 })).toBe('not_queued');
    expect(await store.renewTurnLease({ turnId: 'ta', machineId: 'm1', leaseSeconds: 90 })).toBe(false);
  });

  it('renewal only while live and by the holder', async () => {
    const { store, tick } = storeAt();
    const c = store.addConversation({ ownerId: USER_ID });
    await store.enqueueTurn(enqueueInput('t', c.id));
    expect(await store.renewTurnLease({ turnId: 't', machineId: 'm2', leaseSeconds: 90 })).toBe(false);
    tick(50_000);
    expect(await store.renewTurnLease({ turnId: 't', machineId: 'm1', leaseSeconds: 90 })).toBe(true);
    tick(80_000);
    expect(await store.renewTurnLease({ turnId: 't', machineId: 'm1', leaseSeconds: 90 })).toBe(true);
    tick(91_000);
    expect(await store.renewTurnLease({ turnId: 't', machineId: 'm1', leaseSeconds: 90 })).toBe(false);
  });

  it('pending actions: born pending, one per chat, expiry within a day, stale card expired first (R27)', async () => {
    const { store, tick } = storeAt();
    const c = store.addConversation({ ownerId: USER_ID });
    const call = async (id: string, idx: number) => store.insertToolCall({
      id, turnId: 't', conversationId: c.id, userId: USER_ID, step: 1, idx, tool: 'test.go_live', class: 'live', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'Go live',
    });
    await call('tc1', 0);
    await call('tc2', 1);
    const action = (toolCallId: string, ttlMs = 600_000) => ({
      conversationId: c.id, toolCallId, userId: USER_ID, tool: 'test.go_live', args: {}, argsHash: 'a'.repeat(64), preview: {}, previewHash: 'b'.repeat(64),
      expiresAt: new Date(T0 + ttlMs).toISOString(),
    });
    await expect(store.insertPendingAction(action('tc1', 2 * 86_400_000))).rejects.toThrow();
    await expect(store.insertPendingAction(action('tc1', -1))).rejects.toThrow();
    expect(await store.insertPendingAction(action('tc1'))).toMatchObject({ ok: true });
    expect(await store.insertPendingAction({ ...action('tc2'), expiresAt: new Date(T0 + 900_000).toISOString() })).toEqual({ ok: false, reason: 'pending_exists' });
    tick(600_001);
    expect(await store.expireStalePendingActions(c.id)).toBe(1);
    expect(store.pendingActions[0]).toMatchObject({ state: 'expired', decidedBy: 'expiry' });
    expect(await store.insertPendingAction({ ...action('tc2'), expiresAt: new Date(T0 + 1_200_000).toISOString() })).toMatchObject({ ok: true });
  });

  it('budget usage counts the IST day for the user and for everyone', async () => {
    const { store, set } = storeAt();
    const step = (userId: string, turnId: string, cost: number) => store.insertStep({
      turnId, step: 1, userId, kind: 'model', isError: false, errorCode: null, modelReported: 'claude-opus-5-6', costEstimateUsd: cost,
      inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 1, safetyStops: 0,
      allowanceUtilization: 12, allowanceType: null, allowanceResetsAt: null, usingOverage: null, overageStatus: null,
    });
    set(Date.parse('2026-12-13T18:29:00Z')); // 23:59 IST on the 13th
    await step(USER_ID, 'a', 1);
    set(Date.parse('2026-12-13T18:31:00Z')); // 00:01 IST on the 14th
    await step(USER_ID, 'b', 0.5);
    await step(OTHER_USER_ID, 'c', 0.25);
    const u = await store.budgetUsage(USER_ID, new Date(Date.parse('2026-12-14T10:00:00Z')).toISOString());
    expect(u).toMatchObject({ userSteps: 1, userCostUsd: 0.5, globalSteps: 2, globalCostUsd: 0.75, dayStart: '2026-12-13T18:30:00.000Z' });
    // R31: an odd reading is clamped, never drops the row.
    expect(store.steps[0].allowanceUtilization).toBe(10);
  });

  it('storableUtilization clamps to 0..10 and drops non-numbers', () => {
    expect(storableUtilization(0.123456)).toBe(0.1235);
    expect(storableUtilization(-3)).toBe(0);
    expect(storableUtilization(99)).toBe(10);
    expect(storableUtilization(Number.NaN)).toBe(null);
    expect(storableUtilization(null)).toBe(null);
  });
});

describe('sweepHiku (R26, R29)', () => {
  it('interrupts lapsed running AND queued turns, marks executing calls unknown, expires cards, posts one notice each', async () => {
    const { store, tick } = storeAt();
    const events = new HikuEventBus();
    const c1 = store.addConversation({ ownerId: 'u1' });
    const c2 = store.addConversation({ ownerId: 'u2' });
    const c3 = store.addConversation({ ownerId: 'u3' });
    await store.enqueueTurn(enqueueInput('running', c1.id, 'u1'));
    await store.claimTurnSlot(claim('running'));
    await store.enqueueTurn(enqueueInput('queued', c2.id, 'u2'));
    await store.insertToolCall({
      id: 'tc', turnId: 'running', conversationId: c1.id, userId: 'u1', step: 1, idx: 0, tool: 'test.save_draft', class: 'draft', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'Saving',
    });
    await store.insertToolCall({
      id: 'tc-live', turnId: 'x', conversationId: c3.id, userId: 'u3', step: 1, idx: 0, tool: 'test.go_live', class: 'live', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'Go',
    });
    await store.insertPendingAction({ conversationId: c3.id, toolCallId: 'tc-live', userId: 'u3', tool: 'test.go_live', args: {}, argsHash: 'a'.repeat(64), preview: {}, previewHash: 'b'.repeat(64), expiresAt: new Date(T0 + 60_000).toISOString() });
    await store.enqueueTurn(enqueueInput('fresh', c3.id, 'u3'));

    tick(30_000);
    await store.renewTurnLease({ turnId: 'fresh', machineId: 'm1', leaseSeconds: 90 });
    tick(70_000); // running and queued lapsed (100 s), fresh renewed at 30 s (lease to 120 s)
    let woke = 0;
    events.subscribe(c1.id, () => { woke += 1; });
    const result = await sweepHiku({ store, events, clock: store.clock });
    expect(result).toMatchObject({ turnsInterrupted: 2, toolCallsUnknown: 1, pendingExpired: 1, noticesPosted: 2, errors: 0 });
    expect(store.turnRecord('running')?.state).toBe('interrupted');
    expect(store.turnRecord('queued')?.state).toBe('interrupted');
    expect(store.turnRecord('fresh')?.state).toBe('queued');
    expect(store.toolCalls.find((t) => t.id === 'tc')?.state).toBe('unknown_outcome');
    expect(store.messagesOf(c1.id).at(-1)).toMatchObject({ kind: 'notice', body: HIKU_TEXT.interrupted });
    expect(woke).toBe(2);
    // Idempotent.
    expect(await sweepHiku({ store, clock: store.clock })).toMatchObject({ turnsInterrupted: 0, noticesPosted: 0, pendingExpired: 0 });
  });

  it('keeps going when one step fails', async () => {
    const { store, tick } = storeAt();
    const c = store.addConversation({ ownerId: USER_ID });
    await store.enqueueTurn(enqueueInput('t', c.id));
    tick(91_000);
    store.failOn.add('append_message');
    const result = await sweepHiku({ store, clock: store.clock });
    expect(result).toMatchObject({ turnsInterrupted: 1, noticesPosted: 0, errors: 1 });
    expect(store.turnRecord('t')?.state).toBe('interrupted');
  });
});

describe('HikuEventBus', () => {
  it('wakes listeners of the conversation only; keeps the latest status until turn_end', async () => {
    const bus = new HikuEventBus();
    const seen: string[] = [];
    const off = bus.subscribe('c1', (e) => seen.push(e.type));
    bus.subscribe('c2', () => seen.push('other'));
    bus.emit('c1', { type: 'status', status: { kind: 'thinking' } });
    bus.emit('c1', { type: 'status', status: { kind: 'tool', label: 'Reading' } });
    expect(bus.latestStatus('c1')).toEqual({ kind: 'tool', label: 'Reading' });
    bus.emit('c1', { type: 'turn_end', turnId: 't', state: 'done' });
    expect(bus.latestStatus('c1')).toBe(null);
    expect(seen).toEqual(['status', 'status', 'turn_end']);
    off?.();
    expect(bus.listenerCount('c1')).toBe(0);
  });

  it('waitFor resolves on an event, a timeout or an abort; a throwing listener never breaks emit', async () => {
    const bus = new HikuEventBus();
    bus.subscribe('c', () => { throw new Error('bad listener'); });
    const waiting = bus.waitFor('c', 5_000);
    bus.emit('c', { type: 'message', seq: 3 });
    expect(await waiting).toBe('event');
    expect(await bus.waitFor('c', 10)).toBe('timeout');
    const ctrl = new AbortController();
    const aborted = bus.waitFor('c', 5_000, ctrl.signal);
    ctrl.abort();
    expect(await aborted).toBe('aborted');
    expect(bus.listenerCount('c')).toBe(1);
  });

  it('caps listeners per conversation', async () => {
    const bus = new HikuEventBus();
    for (let i = 0; i < 32; i += 1) expect(bus.subscribe('c', () => undefined)).not.toBe(null);
    expect(bus.subscribe('c', () => undefined)).toBe(null);
    expect(await bus.waitFor('c', 1_000)).toBe('full');
  });
});
