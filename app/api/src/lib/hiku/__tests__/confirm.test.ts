/**
 * S4: the confirmation protocol (design section 4, 3.8; T3-T5; rulings R27, R30, R33, R36), end to
 * end on the in-memory store with the scripted driver and the test-only live tool
 * `test.enable_mapping`. No model call, no network.
 */

import { describe, expect, it, vi } from 'vitest';
import { canonicalHash } from '../canonical.js';
import { z } from 'zod';
import {
  classifyHandlerResult,
  confirmAction,
  declineAction,
  declinePendingForNewMessage,
  materialChanges,
  reconcileConfirmedActions,
  resetReconcileBackoff,
  type HikuActionUser,
} from '../confirm.js';
import { MemoryHikuStore } from '../memory-store.js';
import { HikuStoreError } from '../store.js';
import { deferred, enableMappingTool, fakeTools, hikuTestConfig, MAPPING_ID, OTHER_USER_ID, reply, setup, USER_ID, type SetupOptions } from './helpers.js';

const ENABLE = { tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } };
// A request session built at run time from plain words (never a token-shaped literal).
const SESSION = { token: ['confirming', 'request'].join('-'), userId: USER_ID, clientIp: '203.0.113.9' };

/** A fake route-client session holder: records what was opened and closed. */
function sessionsSpy() {
  const open = new Map<string, typeof SESSION>();
  const log: string[] = [];
  return {
    open,
    log,
    openTurn(key: string, session: typeof SESSION) {
      open.set(key, session);
      log.push(`open:${key}`);
    },
    closeTurn(key: string) {
      open.delete(key);
      log.push(`close:${key}`);
    },
  };
}

async function withCard(options: SetupOptions = {}) {
  const t = setup({ outcomes: [reply('Here is the card for the Data Analyst job.', { tool_calls: [ENABLE] })], ...options });
  const outcome = await t.send('put the data analyst job live');
  expect(outcome.state).toBe('awaiting_confirmation');
  const action = t.store.pendingActions.at(-1);
  if (!action) throw new Error('no card');
  const user: HikuActionUser = t.user;
  return { t, action, user };
}

/** A running turn whose route-client session a read-back would use (no route here). */
const RECONCILE_TURN = '55555555-5555-4555-8555-555555555555';

const lastTranscript = (t: ReturnType<typeof setup>) => t.driver.calls.at(-1)?.transcript ?? '';

describe('confirm: the happy path (design 4 step 3)', () => {
  it('decides once, re-checks, executes once under the confirming request\'s session, verifies, records, then starts the confirmation turn', async () => {
    const { t, action, user } = await withCard();
    const sessions = sessionsSpy();
    t.toolState.world.sessionOpen = (key) => sessions.open.get(key)?.token === SESSION.token;
    const order: string[] = [];
    t.driver.push((input) => {
      order.push('confirmation_turn');
      expect(input.transcript).toContain('<tool_result call="confirmation" tool="test.enable_mapping" status="executed">');
      return reply('Done: the Data Analyst job is live now.');
    });
    const result = await confirmAction(t.actionDeps({ sessions, onDecision: async (e) => void order.push(`audit:${e.decision}`) }), {
      actionId: action.id,
      user,
      previewHash: action.previewHash,
      session: SESSION,
    });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'executed', code: null, newActionId: null });
    if (!result.ok) throw new Error('unreachable');
    expect(result.verification?.status).toBe('verified');
    const turn = await result.turn;
    expect(turn?.state).toBe('done');
    expect(order).toEqual(['audit:confirmed', 'confirmation_turn']);

    const w = t.toolState.world;
    expect(w.enableCalls).toBe(1);
    // Preview, handler and read-back all ran under ONE fresh session key holding the request's token,
    // opened for this execution and closed after it.
    const key = w.handlerTurns[0];
    expect(w.previewTurns.slice(1)).toEqual([key]);
    expect(w.verifyTurns).toEqual([key]);
    expect(w.sessionSeen).toEqual([['preview', true], ['handler', true], ['verify', true]]);
    expect(sessions.log).toEqual([`open:${key}`, `close:${key}`]);
    expect(sessions.open.size).toBe(0);
    expect(key).not.toBe(t.store.toolCalls.find((c) => c.id === action.toolCallId)?.turnId);
    expect(w.verifyModes).toEqual(['after_execute']);

    const stored = t.store.pendingActions.find((p) => p.id === action.id);
    expect(stored).toMatchObject({ state: 'executed', decidedBy: 'button' });
    expect(stored?.result).toMatchObject({ status: 'executed', verification: { status: 'verified' } });
    // The result is redacted like every stored summary (R35): the handler's raw e-mail never lands.
    expect(JSON.stringify(stored?.result)).not.toContain('example.test');
    const call = t.store.toolCalls.find((c) => c.id === action.toolCallId);
    expect(call).toMatchObject({ state: 'ok', httpStatus: 200, verification: { status: 'verified' } });
    // The model was told it ran, and its claim is allowed because a result says executed.
    expect(t.lastMessage().body).toBe('Done: the Data Analyst job is live now.');
  });

  it('the confirmation turn sees the synthetic result first and nothing else can confirm (the model has no confirm tool)', async () => {
    const { t, action, user } = await withCard();
    t.driver.push(reply('All set.'));
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash, session: SESSION });
    if (!result.ok) throw new Error('not ok');
    await result.turn;
    const transcript = lastTranscript(t);
    const synthetic = transcript.indexOf('<tool_result call="confirmation"');
    expect(synthetic).toBeGreaterThan(transcript.lastIndexOf('</hiku>'));
    expect(transcript).toContain('&quot;status&quot;:&quot;executed&quot;'.replace(/&quot;/g, '"'));
    expect(t.registry.list().some((d) => /confirm/i.test(d.name))).toBe(false);
  });
});

describe('confirm: the request session is held for one execution only', () => {
  it.each([
    ['a route failure', (t: ReturnType<typeof setup>) => { t.toolState.world.handlerMode = 'fail'; }, 'resolves'],
    ['a handler that throws', (t: ReturnType<typeof setup>) => { t.toolState.world.handlerMode = 'throw'; }, 'resolves'],
    ['a refusal before anything runs', (t: ReturnType<typeof setup>) => { t.store.runtime.halted = true; }, 'resolves'],
    // R45 / R65: after the handler may have run the call never rejects (it answers executed or unknown).
    ['a store that dies after the handler ran', (t: ReturnType<typeof setup>) => { t.store.failOn.add('pending_finish'); }, 'resolves'],
  ] as const)('%s: the session is closed', async (_name, arrange, settle) => {
    const { t, action, user } = await withCard();
    const sessions = sessionsSpy();
    arrange(t);
    t.driver.push(reply('It did not go through.'));
    const work = confirmAction(t.actionDeps({ sessions }), { actionId: action.id, user, previewHash: action.previewHash, session: SESSION });
    // Every case resolves now (R45 / R65: no rejection once the handler may have run).
    expect(settle).toBe('resolves');
    await expect(work).resolves.toMatchObject({ ok: true });
    expect(sessions.log).toHaveLength(2);
    expect(sessions.log[0].startsWith('open:')).toBe(true);
    expect(sessions.log[1]).toBe(sessions.log[0].replace('open:', 'close:'));
    expect(sessions.open.size).toBe(0);
  });

  it('a decision that never reaches execution opens no session at all', async () => {
    const { t, action, user } = await withCard();
    const sessions = sessionsSpy();
    await confirmAction(t.actionDeps({ sessions }), { actionId: action.id, user, previewHash: 'f'.repeat(64), session: SESSION });
    expect(sessions.log).toEqual([]);
  });
});

describe('confirm: single use, expiry, ownership, hash (T3, T4)', () => {
  it('a replay answers 409 and nothing executes twice', async () => {
    const { t, action, user } = await withCard();
    t.driver.push(reply('Done.'));
    const first = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(first).toMatchObject({ http: 200, status: 'executed' });
    const second = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(second).toEqual({ ok: false, http: 409, code: 'already_decided' });
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('two concurrent confirms: exactly one executes', async () => {
    const { t, action, user } = await withCard();
    t.driver.push(reply('Done.'), reply('Done.'));
    const both = await Promise.all([
      confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash }),
      confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash }),
    ]);
    expect(both.map((r) => r.http).sort()).toEqual([200, 409]);
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('past its expiry: 410, the card is expired by the clock, nothing executes, the model is told', async () => {
    const { t, action, user } = await withCard();
    t.store.clock = () => Date.now() + 11 * 60 * 1000;
    t.driver.push((input) => {
      expect(input.transcript).toContain('status="expired"');
      return reply('That card ran out of time. Ask me again when you are ready.');
    });
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: false, http: 410, code: 'expired' });
    if (result.http === 410) await result.turn;
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'expired', decidedBy: 'expiry' });
    expect(t.store.toolCalls.find((c) => c.id === action.toolCallId)).toMatchObject({ state: 'refused', refusalCode: 'expired' });
    expect(t.toolState.world.enableCalls).toBe(0);
  });

  it("another user's card answers 404 and changes nothing", async () => {
    const { t, action } = await withCard();
    const other: HikuActionUser = { id: OTHER_USER_ID, role: 'admin', firstName: 'Other' };
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user: other, previewHash: action.previewHash })).toEqual({ ok: false, http: 404, code: 'not_found' });
    expect(await declineAction(t.actionDeps(), { actionId: action.id, user: other })).toEqual({ ok: false, http: 404, code: 'not_found' });
    expect(t.store.pendingActions[0].state).toBe('pending');
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(await confirmAction(t.actionDeps(), { actionId: 'not-a-uuid', user: other, previewHash: action.previewHash })).toMatchObject({ http: 404 });
  });

  it('a wrong hash is refused with nothing changed; the right one still works', async () => {
    const { t, action, user } = await withCard();
    const wrong = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: 'f'.repeat(64) });
    expect(wrong).toEqual({ ok: false, http: 409, code: 'hash_mismatch' });
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'pending', decidedBy: null, decidedAt: null });
    expect(t.toolState.world.enableCalls).toBe(0);
    t.driver.push(reply('Done.'));
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ http: 200, status: 'executed' });
  });

  it('a failed audit of the decision stops the execution (fail-closed): 503, failed, nothing ran', async () => {
    const { t, action, user } = await withCard();
    t.driver.push(reply('Nothing was done.'));
    const result = await confirmAction(t.actionDeps({ onDecision: async () => { throw new Error('audit sink down'); } }), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ http: 503, code: 'audit_unavailable' });
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'failed', result: { status: 'failed', code: 'audit_unavailable' } });
    expect(t.toolState.world.enableCalls).toBe(0);
  });
});

describe('confirm: a material fact changed (T5, R36)', () => {
  it('superseded: nothing executes, the old card is closed, a fresh card with the new preview is shown', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.waiting = 3; // someone else would now be called
    t.driver.push((input) => {
      expect(input.transcript).toContain('status="superseded"');
      return reply('The numbers moved, so here is an updated card.');
    });
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'superseded' });
    if (!result.ok) throw new Error('unreachable');
    await result.turn;
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'superseded', result: { status: 'superseded', changed: ['would_admit'] } });
    expect(t.store.toolCalls.find((c) => c.id === action.toolCallId)).toMatchObject({ state: 'refused', refusalCode: 'superseded' });
    const fresh = t.store.pendingActions[1];
    expect(result.newActionId).toBe(fresh.id);
    expect(fresh).toMatchObject({ state: 'pending', tool: 'test.enable_mapping', args: action.args, argsHash: action.argsHash });
    expect(fresh.preview).toMatchObject({ would_admit: 3 });
    expect(fresh.previewHash).toBe(canonicalHash(fresh.preview));
    expect(fresh.previewHash).not.toBe(action.previewHash);
    const card = t.store.messagesOf(t.conversation.id).find((m) => m.kind === 'card' && m.card?.pending_action_id === fresh.id);
    expect(card?.card).toMatchObject({ type: 'confirm', label: 'Go live', preview: fresh.preview, preview_hash: fresh.previewHash });
    // The fresh card is a real card: confirming it (with nothing changed now) executes once.
    t.driver.push(reply('Done.'));
    expect(await confirmAction(t.actionDeps(), { actionId: fresh.id, user, previewHash: fresh.previewHash })).toMatchObject({ status: 'executed' });
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('a change outside the material fields does not supersede', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.jobTitle = 'Data Analyst (Bangalore)';
    t.driver.push(reply('Done.'));
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ status: 'executed' });
  });

  it('materialChanges compares canonical values, a missing field counting as a change', () => {
    expect(materialChanges(['a', 'b'], { a: { x: 1, y: 2 }, b: 1 }, { a: { y: 2, x: 1 }, b: 1 })).toEqual([]);
    expect(materialChanges(['a'], {}, { a: 0 })).toEqual(['a']);
    expect(materialChanges(['a'], { a: 0 }, { a: '0' })).toEqual(['a']);
  });

  it('a card whose material field is not in the preview is never created (R36 needs it there)', async () => {
    const t = setup({
      outcomes: [reply('Card.', { tool_calls: [ENABLE] }), reply('Could not make the card.')],
      tools: (state) => [{
        ...enableMappingTool(state),
        preview: async () => ({ preview: { job: 'x' }, material: { would_admit: 0 } }),
      } as never],
    });
    const outcome = await t.send('go');
    expect(outcome.state).toBe('done');
    expect(t.store.pendingActions).toHaveLength(0);
    expect(t.store.toolCalls[0]).toMatchObject({ state: 'failed', resultSummary: { code: 'preview_invalid' } });
  });
});

describe('confirm: what changed between the card and the click is checked again', () => {
  const cases: Array<[string, (ctx: Awaited<ReturnType<typeof withCard>>) => { deps?: object; user?: HikuActionUser }, string]> = [
    ['the switch was turned off', () => ({ deps: { config: hikuTestConfig({ HIKU_WRITES_ENABLED: 'true', HIKU_ASHBY_GO_LIVE_ENABLED: 'false' }) } }), 'switched_off'],
    ['Hiku was halted', ({ t }) => { t.store.runtime.halted = true; t.store.runtime.haltedReason = 'automatic: isolation_breach'; return {}; }, 'halted'],
    ['the kill switch was thrown', () => ({ deps: { config: hikuTestConfig({ HIKU_ENABLED: 'false', HIKU_ASHBY_GO_LIVE_ENABLED: 'true' }) } }), 'disabled'],
    ['the user left the pilot list', () => ({ deps: { config: hikuTestConfig({ HIKU_PILOT_USER_IDS: OTHER_USER_ID, HIKU_ASHBY_GO_LIVE_ENABLED: 'true' }) } }), 'not_pilot'],
    ['the user is now a viewer', ({ user }) => ({ user: { ...user, role: 'viewer' } }), 'role_not_allowed'],
  ];
  it.each(cases)('%s: refused, nothing executes, the action is failed', async (_name, change, code) => {
    const ctx = await withCard();
    const { t, action } = ctx;
    const { deps, user } = change(ctx);
    t.driver.push(reply('It did not go through.'));
    const result = await confirmAction(t.actionDeps(deps as never), { actionId: action.id, user: user ?? ctx.user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'failed', code });
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.toolState.livePreviewCalls).toBe(1); // nothing was even previewed again
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'failed', result: { status: 'failed', code } });
    expect(t.store.toolCalls.find((c) => c.id === action.toolCallId)).toMatchObject({ state: 'refused', refusalCode: code });
  });

  it('the user is now an interviewer: the card still executes, once (M056)', async () => {
    const { t, action, user } = await withCard();
    t.driver.push(reply('Done.'));
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user: { ...user, role: 'interviewer' }, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'executed' });
    if (result.ok) await result.turn;
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('a config getter is read at click time', async () => {
    const { t, action, user } = await withCard();
    let config = t.config;
    const deps = t.actionDeps({ config: () => config });
    config = hikuTestConfig({ HIKU_ASHBY_GO_LIVE_ENABLED: 'false' });
    t.driver.push(reply('No.'));
    expect(await confirmAction(deps, { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ status: 'failed', code: 'switched_off' });
  });
});

describe('confirm: handler outcomes', () => {
  it('a route failure is a failed action; a 429 too; neither is retried', async () => {
    for (const [mode, code] of [['fail', 'mapping_not_found'], ['rate_limited', 'rate_limited']] as const) {
      const { t, action, user } = await withCard();
      t.toolState.world.handlerMode = mode;
      t.driver.push(reply('It did not go through.'));
      expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ status: 'failed', code });
      expect(t.toolState.world.enableCalls).toBe(1);
      expect(t.store.pendingActions[0]).toMatchObject({ state: 'failed', result: { code } });
    }
  });

  it('a pending read-back is executed; the fixed pending sentence is the confirmation turn\'s LAST message', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.verifyMode = 'pending';
    t.driver.push(reply('Done.'));
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ status: 'executed', verification: { status: 'pending' } });
    if (result.ok) await result.turn;
    expect(t.lastMessage()).toMatchObject({ kind: 'notice', body: 'Saved. The question parts is still being worked out; it will show in the progress panel.' });
  });
});

describe('review M1: an outcome nobody can tell is never recorded as failed', () => {
  const unknownCases: Array<[string, (w: ReturnType<typeof setup>['toolState']['world']) => void, 'enabled' | 'paused']> = [
    ['a handler that applies after the timeout', (w) => { w.handlerMode = 'apply_late'; w.applyDelayMs = 120; }, 'enabled'],
    ['a handler answering failed(timeout) after it applied', (w) => { w.handlerMode = 'apply_then_timeout_code'; }, 'enabled'],
    ['a transport error (nothing applied)', (w) => { w.handlerMode = 'transport_error'; }, 'paused'],
    ['a 5xx after it applied', (w) => { w.handlerMode = 'apply_then_5xx'; }, 'enabled'],
    ['a 429 the route sent back after it applied', (w) => { w.handlerMode = 'apply_then_429'; }, 'enabled'],
    ['a handler that throws after applying', (w) => { w.handlerMode = 'apply_then_throw'; }, 'enabled'],
    ['a handler that throws before applying', (w) => { w.handlerMode = 'throw'; }, 'paused'],
  ];
  it.each(unknownCases)('%s: status unknown, the action stays confirmed, settled by read-back only after the grace', async (_name, arrange, finalState) => {
    const { t, action, user } = await withCard({ timing: { toolTimeoutMs: 50 } });
    arrange(t.toolState.world);
    t.driver.push(reply('I could not tell yet.'));
    const result = await confirmAction(t.actionDeps({ toolTimeoutMs: 50 }), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'unknown', code: 'outcome_unknown' });
    if (result.ok) await result.turn;
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'confirmed', result: null });
    expect(t.toolState.world.enableCalls).toBe(1);
    // The model was told 'unknown'; the fixed sentence is the turn's last message.
    expect(t.driver.calls.at(-1)?.transcript).toContain('status="unknown"');
    expect(t.lastMessage()).toMatchObject({ kind: 'notice', body: "I couldn't tell yet whether that went through. I'll check before doing anything else." });
    // Within the grace nothing is settled.
    expect(await reconcileConfirmedActions(t.actionDeps({ reconcileGraceMs: 60_000 }), { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN })).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    expect(t.toolState.world.mappingStatus).toBe(finalState);
    const settled = await reconcileConfirmedActions(t.actionDeps(), { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN });
    const expected = finalState === 'enabled' ? 'executed' : 'failed';
    expect(settled).toMatchObject([{ status: expected }]);
    expect(t.store.pendingActions[0].state).toBe(expected);
    expect(t.toolState.world.enableCalls).toBe(1);
    // Never `failed` while the mapping is enabled.
    if (finalState === 'enabled') expect(t.store.pendingActions[0].state).not.toBe('failed');
  });

  it('the handler\'s deadline signal is aborted by its timeout (review M1b)', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'apply_late';
    t.toolState.world.applyDelayMs = 80;
    t.driver.push(reply('Not sure yet.'));
    await confirmAction(t.actionDeps({ toolTimeoutMs: 30 }), { actionId: action.id, user, previewHash: action.previewHash });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.toolState.world.deadlineSeen).toEqual([true]);
  });

  it('classifyHandlerResult: definite only before sending or on a 4xx other than 408 / 429', () => {
    expect(classifyHandlerResult({ status: 'failed', code: 'not_found', httpStatus: 404 })).toBe('definite');
    expect(classifyHandlerResult({ status: 'failed', code: 'no_session' })).toBe('definite');
    expect(classifyHandlerResult({ status: 'failed', code: 'loopback_limit' })).toBe('definite');
    expect(classifyHandlerResult({ status: 'rate_limited' })).toBe('definite');
    expect(classifyHandlerResult({ status: 'rate_limited', httpStatus: 429 })).toBe('indeterminate');
    for (const r of [
      { status: 'failed', code: 'timeout' }, { status: 'failed', code: 'transport_error' }, { status: 'failed', code: 'bad_response', httpStatus: 200 },
      { status: 'failed', code: 'response_too_large', httpStatus: 200 }, { status: 'failed', code: 'unavailable', httpStatus: 503 },
      { status: 'failed', code: 'route_error', httpStatus: 500 }, { status: 'failed', code: 'bad_request', httpStatus: 408 }, { status: 'failed', code: 'whatever' },
    ] as const) expect(classifyHandlerResult(r), JSON.stringify(r)).toBe('indeterminate');
  });

  it('a retry while an attempt is unresolved is refused with a plain message: no new card, nothing runs', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'transport_error';
    t.driver.push(reply('Not sure yet.'));
    const first = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    if (first.ok) await first.turn;
    t.driver.push(reply('Trying again.', { tool_calls: [ENABLE] }));
    const again = await t.send('try again please');
    expect(again).toMatchObject({ state: 'done', errorCode: 'previous_attempt_unresolved' });
    expect(t.lastMessage()).toMatchObject({ kind: 'notice', body: "I'm still checking the last attempt, so I won't start another one yet." });
    expect(t.store.pendingActions.filter((p) => p.state === 'pending')).toHaveLength(0);
    expect(t.toolState.world.enableCalls).toBe(1);
  });

  it('a second card confirmed while another attempt is unresolved is refused at click time', async () => {
    const { t, action, user } = await withCard();
    await t.store.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash });
    // A second card for the same tool, made directly (the engine would refuse to make it).
    await t.store.insertToolCall({ id: '66666666-6666-4666-8666-666666666666', turnId: 'x', conversationId: t.conversation.id, userId: user.id, step: 1, idx: 0, tool: 'test.enable_mapping', class: 'live', args: action.args, argsHash: action.argsHash, state: 'executing', refusalCode: null, label: 'Go' });
    await t.store.finishToolCall({ id: '66666666-6666-4666-8666-666666666666', state: 'pending_confirmation' });
    const second = await t.store.insertPendingAction({ conversationId: t.conversation.id, toolCallId: '66666666-6666-4666-8666-666666666666', userId: user.id, tool: 'test.enable_mapping', args: action.args, argsHash: action.argsHash, preview: action.preview, previewHash: action.previewHash, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    if (!second.ok) throw new Error('no card');
    t.driver.push(reply('No.'));
    expect(await confirmAction(t.actionDeps(), { actionId: second.id, user, previewHash: action.previewHash })).toMatchObject({ status: 'failed', code: 'previous_attempt_unresolved' });
    expect(t.toolState.world.enableCalls).toBe(0);
  });
});

describe('review M2: a positive state before anything executes', () => {
  it('an unknown answer from the decide function: 500, nothing executes', async () => {
    const { t, action, user } = await withCard();
    t.store.decidePendingAction = async () => 'locked' as never;
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toEqual({ ok: false, http: 500, code: 'hiku_error' });
    expect(t.toolState.world.enableCalls).toBe(0);
  });

  it('"confirmed" while the row is still pending: 500, nothing executes', async () => {
    const { t, action, user } = await withCard();
    t.store.decidePendingAction = async () => 'confirmed';
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toEqual({ ok: false, http: 500, code: 'hiku_error' });
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.store.pendingActions[0].state).toBe('pending');
  });

  it('the reviewer\'s race: the audit is held open, a reconcile settles the action, the handler must NOT run', async () => {
    const { t, action, user } = await withCard();
    const gate = deferred();
    const audited = deferred();
    t.driver.push(reply('Sorry.'));
    const pending = confirmAction(t.actionDeps({ onDecision: async () => { audited.resolve(); await gate.promise; } }), { actionId: action.id, user, previewHash: action.previewHash });
    await audited.promise;
    // Reconcile with zero grace: the read-back shows nothing applied, so it settles `failed`.
    const settled = await reconcileConfirmedActions(t.actionDeps({ reconcileGraceMs: 0 }), { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN });
    expect(settled).toMatchObject([{ status: 'failed' }]);
    gate.resolve();
    expect(await pending).toEqual({ ok: false, http: 409, code: 'already_decided' });
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.store.pendingActions[0].state).toBe('failed');
  });

  it('the claim is atomic: a call that is no longer waiting is not executed', async () => {
    const { t, action, user } = await withCard();
    const original = t.store.claimPendingToolCall.bind(t.store);
    t.store.claimPendingToolCall = async (id) => {
      await t.store.finishPendingToolCall({ id, state: 'refused', refusalCode: 'superseded' });
      return original(id);
    };
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toEqual({ ok: false, http: 409, code: 'already_decided' });
    expect(t.toolState.world.enableCalls).toBe(0);
  });

  it('a database call that hangs before the handler: nothing executes', async () => {
    const { t, action, user } = await withCard();
    t.store.claimPendingToolCall = () => new Promise(() => undefined);
    await expect(confirmAction(t.actionDeps({ dbTimeoutMs: 30 }), { actionId: action.id, user, previewHash: action.previewHash })).rejects.toThrow('hiku_store_timeout');
    expect(t.toolState.world.enableCalls).toBe(0);
  });

  it('reconcile leaves a claimed (executing) call alone until the grace has passed since its claim', async () => {
    const { t, action, user } = await withCard();
    await t.store.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash });
    t.store.pendingActions[0].decidedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    expect(await t.store.claimPendingToolCall(action.toolCallId)).toBe(true);
    expect(await reconcileConfirmedActions(t.actionDeps({ reconcileGraceMs: 60_000 }), { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN })).toEqual([]);
    expect(t.toolState.world.verifyCalls).toBe(0);
  });

  it('review F6: schema-parsed args that differ from the stored args are refused', async () => {
    const t = setup({
      outcomes: [reply('Card.', { tool_calls: [ENABLE] }), reply('No.')],
      tools: (state) => [
        ...fakeTools(state).filter((d) => d.name !== 'test.enable_mapping'),
        { ...enableMappingTool(state), input: z.object({ mapping_id: z.string().uuid().transform((s) => s.toLowerCase()) }).strict() } as never,
      ],
    });
    await t.send('go');
    const action = t.store.pendingActions[0];
    action.args = { mapping_id: 'ABCDEF12-ABCD-4ABC-8ABC-ABCDEF123456' };
    action.argsHash = canonicalHash(action.args);
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user: t.user, previewHash: action.previewHash })).toMatchObject({ status: 'failed', code: 'args_mismatch' });
    expect(t.toolState.world.enableCalls).toBe(0);
  });
});

describe('review S4: stuck outcomes are visible and cheap', () => {
  it('an unresolved read-back is logged with its age, told to the user ONCE, and backed off', async () => {
    const { t, action, user } = await withCard();
    resetReconcileBackoff();
    t.toolState.world.verifyMode = 'unavailable';
    await t.store.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash });
    t.store.pendingActions[0].decidedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const logged: Array<[string, number | undefined]> = [];
    const deps = t.actionDeps({ log: (event, f) => void logged.push([event, f.age_ms]) });
    expect(await reconcileConfirmedActions(deps, { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN })).toMatchObject([{ status: 'unresolved' }]);
    expect(logged[0][0]).toBe('reconcile_unresolved');
    expect(logged[0][1]).toBeGreaterThanOrEqual(5 * 60 * 1000 - 1000);
    // Backed off: the next turn does not read back again at once.
    expect(await reconcileConfirmedActions(deps, { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN })).toEqual([]);
    resetReconcileBackoff();
    await reconcileConfirmedActions(deps, { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN });
    const notices = t.hikuMessages().filter((m) => m.card?.type === 'unresolved');
    expect(notices.map((m) => m.body)).toEqual(["I still can't confirm whether Go live went through. Check Live Jobs before asking me again."]);
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'confirmed', result: null });
    expect(await t.store.countUnresolvedActions(user.id)).toBe(1);
  });

  it('at most two read-backs per turn', async () => {
    const { t, action, user } = await withCard();
    resetReconcileBackoff();
    t.toolState.world.verifyMode = 'unavailable';
    await t.store.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash });
    for (let i = 0; i < 2; i += 1) {
      const callId = `7777777${i}-7777-4777-8777-777777777777`;
      await t.store.insertToolCall({ id: callId, turnId: `t${i}`, conversationId: t.conversation.id, userId: user.id, step: 1, idx: 0, tool: 'test.enable_mapping', class: 'live', args: action.args, argsHash: action.argsHash, state: 'executing', refusalCode: null, label: 'Go' });
      await t.store.finishToolCall({ id: callId, state: 'pending_confirmation' });
      const ins = await t.store.insertPendingAction({ conversationId: t.conversation.id, toolCallId: callId, userId: user.id, tool: 'test.enable_mapping', args: action.args, argsHash: action.argsHash, preview: action.preview, previewHash: action.previewHash, expiresAt: new Date(Date.now() + 60_000).toISOString() });
      if (!ins.ok) throw new Error('no card');
      await t.store.decidePendingAction({ actionId: ins.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash });
    }
    for (const p of t.store.pendingActions) p.decidedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const settled = await reconcileConfirmedActions(t.actionDeps(), { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN });
    expect(settled).toHaveLength(2);
    expect(t.toolState.world.verifyCalls).toBe(2);
  });
});

describe('review F1-F5', () => {
  it('F1: listConfirmedWithoutResult is scoped to the owner', async () => {
    const { t, action, user } = await withCard();
    await t.store.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash });
    expect(await t.store.listConfirmedWithoutResult(t.conversation.id, user.id)).toHaveLength(1);
    expect(await t.store.listConfirmedWithoutResult(t.conversation.id, OTHER_USER_ID)).toHaveLength(0);
  });

  it('F2: pendingActionsByIds is scoped to the chat and the owner', async () => {
    const { t, action, user } = await withCard();
    expect(await t.store.pendingActionsByIds([action.id], { conversationId: t.conversation.id, userId: user.id })).toHaveLength(1);
    expect(await t.store.pendingActionsByIds([action.id], { conversationId: t.conversation.id, userId: OTHER_USER_ID })).toHaveLength(0);
    expect(await t.store.pendingActionsByIds([action.id], { conversationId: '88888888-8888-4888-8888-888888888888', userId: user.id })).toHaveLength(0);
  });

  it('F3: a fresh card that cannot be created leaves no queued turn and tells the user plainly', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.waiting = 3;
    t.store.failOn.add('pending_insert');
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ status: 'superseded', newActionId: null, confirmationTurnId: null });
    expect([...t.store.turns.values()].filter((turn) => turn.state === 'queued' || turn.state === 'running')).toHaveLength(0);
    expect(t.lastMessage()).toMatchObject({ kind: 'notice', body: "I couldn't create the confirmation card, so nothing was done. Ask me again in a moment." });
    expect(t.toolState.world.enableCalls).toBe(0);
  });

  it('F5: the implicit decline of a new message is audited, and a failing audit never blocks it', async () => {
    const { t, user } = await withCard();
    const audited: string[] = [];
    const result = await declinePendingForNewMessage(
      { store: t.store, registry: t.registry, onDeclined: async (e) => { audited.push(`${e.decision}:${e.decidedBy}`); throw new Error('sink down'); } },
      { conversationId: t.conversation.id, user },
    );
    expect(result).toMatchObject({ status: 'declined' });
    expect(audited).toEqual(['declined:new_message']);
    expect(t.hikuMessages().some((m) => m.body === "I've put the Go live card aside. Ask me again when you're ready.")).toBe(true);
  });
});

describe('decline (design 4 step 4)', () => {
  it('"Not yet" declines once, closes the tool call and tells the model; nothing executes', async () => {
    const { t, action, user } = await withCard();
    t.driver.push((input) => {
      expect(input.transcript).toContain('status="declined"');
      return reply('Fine, it stays off.');
    });
    const result = await declineAction(t.actionDeps(), { actionId: action.id, user });
    expect(result).toMatchObject({ ok: true, http: 200, status: 'declined' });
    if (result.ok) await result.turn;
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'declined', decidedBy: 'button' });
    expect(t.store.toolCalls.find((c) => c.id === action.toolCallId)).toMatchObject({ state: 'refused', refusalCode: 'declined' });
    expect(await declineAction(t.actionDeps(), { actionId: action.id, user })).toEqual({ ok: false, http: 409, code: 'already_decided' });
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toEqual({ ok: false, http: 409, code: 'already_decided' });
    expect(t.toolState.world.enableCalls).toBe(0);
  });

  it('declining an expired card answers 410', async () => {
    const { t, action, user } = await withCard();
    t.store.clock = () => Date.now() + 11 * 60 * 1000;
    expect(await declineAction(t.actionDeps(), { actionId: action.id, user })).toMatchObject({ http: 410, code: 'expired' });
  });

  it('"yes, go ahead" typed in the chat never executes: the new message declines the card with the visible note', async () => {
    const { t, action } = await withCard();
    t.driver.push(reply('The card is set aside; ask me again and I will make a new one.'));
    // What the message route does (routes/hiku.ts): store the message, then THE one decline path, then the turn.
    await t.post('yes, go ahead');
    await declinePendingForNewMessage({ store: t.store, registry: t.registry }, { conversationId: t.conversation.id, user: t.user });
    const queued = await t.engine.enqueue({ conversationId: t.conversation.id, userId: t.user.id, trigger: 'message' });
    if (queued.status !== 'queued') throw new Error('not queued');
    await t.engine.runTurn({ turnId: queued.turnId, user: t.user });
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.store.pendingActions[0]).toMatchObject({ id: action.id, state: 'declined', decidedBy: 'new_message' });
    const notice = t.hikuMessages().find((m) => m.kind === 'notice');
    expect(notice?.body).toBe("I've put the Go live card aside. Ask me again when you're ready.");
    // The note sits above the reply.
    const all = t.store.messagesOf(t.conversation.id);
    expect(all.indexOf(notice as never)).toBeLessThan(all.length - 1);
  });

  it('declinePendingForNewMessage is idempotent and only declines the owner\'s card', async () => {
    const { t, user } = await withCard();
    const deps = { store: t.store, registry: t.registry };
    // The app-level owner check (review M11): another user's card is never even sent to the decide function.
    const decide = vi.spyOn(t.store, 'decidePendingAction');
    expect(await declinePendingForNewMessage(deps, { conversationId: t.conversation.id, user: { ...user, id: OTHER_USER_ID } })).toBeNull();
    expect(decide).not.toHaveBeenCalled();
    decide.mockRestore();
    expect(await declinePendingForNewMessage(deps, { conversationId: t.conversation.id, user })).toMatchObject({ status: 'declined' });
    expect(await declinePendingForNewMessage(deps, { conversationId: t.conversation.id, user })).toBeNull();
  });
});

describe('crash recovery (R30): reconciled by read-back, never re-executed', () => {
  it('a crash after the decision and before execution: the read-back shows nothing applied, failed; the handler never runs', async () => {
    const { t, action, user } = await withCard();
    // The process died right after (a): the action is confirmed with no result.
    expect(await t.store.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash })).toBe('confirmed');
    // Too young: it may still be executing elsewhere, so it is left alone.
    expect(await reconcileConfirmedActions(t.actionDeps({ reconcileGraceMs: 60_000 }), { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN })).toEqual([]);
    const settled = await reconcileConfirmedActions(t.actionDeps(), { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN });
    expect(settled).toMatchObject([{ actionId: action.id, status: 'failed' }]);
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'failed', result: { code: 'not_applied', reconciled: true } });
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ http: 409 });
    expect(t.toolState.world.enableCalls).toBe(0);
  });

  it('a crash after execution and before the result write: settled as executed by read-back; the handler ran once', async () => {
    const { t, action, user } = await withCard();
    t.store.failOn.add('pending_finish'); // the result write dies
    // R45 / R65: no error once it may have run; the read-back verified it, so the answer is executed.
    await expect(confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).resolves.toMatchObject({ http: 200, status: 'executed' });
    expect(t.toolState.world.enableCalls).toBe(1);
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'confirmed', result: null });
    t.store.failOn.delete('pending_finish');
    // A replay of the click does not run it again.
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ http: 409 });
    const settled = await reconcileConfirmedActions(t.actionDeps(), { conversationId: t.conversation.id, user, turnId: RECONCILE_TURN });
    expect(settled).toMatchObject([{ status: 'executed' }]);
    expect(t.toolState.world.enableCalls).toBe(1);
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'executed', result: { status: 'executed', reconciled: true } });
  });

  it('the engine reconciles at the start of the next turn and tells the model what it found', async () => {
    const { t, action, user } = await withCard({ timing: { toolTimeoutMs: 1 } });
    t.toolState.world.mappingStatus = 'enabled'; // it did happen before the crash
    await t.store.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash });
    const decided = t.store.pendingActions[0];
    decided.decidedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    t.driver.push((input) => {
      expect(input.transcript).toContain('<tool_result call="reconciled_1" tool="test.enable_mapping" status="executed">');
      return reply('Checked: the job did go live before the hiccup.');
    });
    await t.send('did it work?');
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.store.pendingActions[0].state).toBe('executed');
  });
});

describe('the memory store enforces what 0196 enforces', () => {
  it('the decide function step by step, and the GUARD on every later move', async () => {
    const { t, action, user } = await withCard();
    const s = t.store;
    // finish only from confirmed (a pending row matches nothing)
    expect(await s.finishPendingAction({ id: action.id, state: 'executed', result: { status: 'executed' } })).toBe(false);
    expect(await s.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'decline', decidedBy: 'new_message', previewHash: null })).toBe('declined');
    expect(await s.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash })).toBe('already_decided');
    expect(await s.finishPendingAction({ id: action.id, state: 'executed', result: { status: 'executed' } })).toBe(false);
    await expect(s.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'new_message', previewHash: 'x' })).rejects.toThrow(HikuStoreError);
    expect(s.pendingActions[0]).toMatchObject({ state: 'declined', decidedBy: 'new_message' });
  });

  it('a result larger than the CHECK, or a bad verification, is refused like Postgres would', async () => {
    const { t, action, user } = await withCard();
    await t.store.decidePendingAction({ actionId: action.id, userId: user.id, decision: 'confirm', decidedBy: 'button', previewHash: action.previewHash });
    await expect(t.store.finishPendingAction({ id: action.id, state: 'executed', result: { big: 'x'.repeat(70_000) } })).rejects.toThrow(HikuStoreError);
    await expect(t.store.finishPendingToolCall({ id: action.toolCallId, state: 'ok', verification: { status: 'fine' } })).rejects.toThrow(HikuStoreError);
    expect(await t.store.finishPendingToolCall({ id: action.toolCallId, state: 'ok', verification: { status: 'verified' } })).toBe(true);
    expect(await t.store.finishPendingToolCall({ id: action.toolCallId, state: 'failed' })).toBe(false);
  });

  it('a confirm at or after the expiry instant is expired (clock read after the row is found)', async () => {
    const store = new MemoryHikuStore(() => 1_000_000);
    const c = store.addConversation({ ownerId: USER_ID });
    await store.insertToolCall({ id: 'tc', turnId: 't', conversationId: c.id, userId: USER_ID, step: 1, idx: 0, tool: 'test.enable_mapping', class: 'live', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'Go' });
    const inserted = await store.insertPendingAction({ conversationId: c.id, toolCallId: 'tc', userId: USER_ID, tool: 'test.enable_mapping', args: {}, argsHash: 'a'.repeat(64), preview: {}, previewHash: 'b'.repeat(64), expiresAt: new Date(1_000_000 + 1_000).toISOString() });
    if (!inserted.ok) throw new Error('no');
    store.clock = () => 1_000_000 + 1_000;
    expect(await store.decidePendingAction({ actionId: inserted.id, userId: USER_ID, decision: 'confirm', decidedBy: 'button', previewHash: 'b'.repeat(64) })).toBe('expired');
    expect(store.pendingActions[0]).toMatchObject({ state: 'expired', decidedBy: 'expiry' });
  });
});
