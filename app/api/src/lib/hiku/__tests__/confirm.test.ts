/**
 * S4: the confirmation protocol (design section 4, 3.8; T3-T5; rulings R27, R30, R33, R36), end to
 * end on the in-memory store with the scripted driver and the test-only live tool
 * `test.enable_mapping`. No model call, no network.
 */

import { describe, expect, it } from 'vitest';
import { canonicalHash } from '../canonical.js';
import {
  confirmAction,
  declineAction,
  declinePendingForNewMessage,
  materialChanges,
  reconcileConfirmedActions,
  type HikuActionUser,
} from '../confirm.js';
import { MemoryHikuStore } from '../memory-store.js';
import { HikuStoreError } from '../store.js';
import { enableMappingTool, hikuTestConfig, MAPPING_ID, OTHER_USER_ID, reply, setup, USER_ID, type SetupOptions } from './helpers.js';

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
    ['a store that dies after the handler ran', (t: ReturnType<typeof setup>) => { t.store.failOn.add('pending_finish'); }, 'rejects'],
  ] as const)('%s: the session is closed', async (_name, arrange, settle) => {
    const { t, action, user } = await withCard();
    const sessions = sessionsSpy();
    arrange(t);
    t.driver.push(reply('It did not go through.'));
    const work = confirmAction(t.actionDeps({ sessions }), { actionId: action.id, user, previewHash: action.previewHash, session: SESSION });
    if (settle === 'rejects') await expect(work).rejects.toThrow();
    else await work;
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
    ['the user is now an interviewer', ({ user }) => ({ user: { ...user, role: 'interviewer' } }), 'role_not_allowed'],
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

  it('a handler that threw after applying is settled by reading back: executed, never run again', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'apply_then_throw';
    t.driver.push(reply('It went through.'));
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ status: 'executed', code: 'reconciled' });
    expect(t.toolState.world.enableCalls).toBe(1);
    expect(t.toolState.world.verifyModes).toEqual(['reconcile']);
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'executed', result: { reconciled: true } });
  });

  it('a handler that threw before applying: the read-back shows it was not applied, failed', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'throw';
    t.driver.push(reply('It did not go through.'));
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ status: 'failed', code: 'not_applied' });
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'failed', result: { code: 'not_applied' } });
  });

  it('a handler that threw and a read-back that does not answer: left confirmed for a later read-back', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.handlerMode = 'throw';
    t.toolState.world.verifyMode = 'unavailable';
    t.driver.push(reply('I could not tell.'));
    expect(await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).toMatchObject({ status: 'failed', code: 'outcome_unknown' });
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'confirmed', result: null });
    expect(t.store.toolCalls.find((c) => c.id === action.toolCallId)?.state).toBe('pending_confirmation');
  });

  it('a pending read-back is executed with the fixed pending sentence', async () => {
    const { t, action, user } = await withCard();
    t.toolState.world.verifyMode = 'pending';
    t.driver.push(reply('Done.'));
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash });
    expect(result).toMatchObject({ status: 'executed', verification: { status: 'pending' } });
    expect(t.hikuMessages().some((m) => m.kind === 'notice' && m.body === 'Saved. The question parts is still being worked out; it will show in the progress panel.')).toBe(true);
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
    expect(await declinePendingForNewMessage(deps, { conversationId: t.conversation.id, user: { ...user, id: OTHER_USER_ID } })).toBeNull();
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
    await expect(confirmAction(t.actionDeps(), { actionId: action.id, user, previewHash: action.previewHash })).rejects.toThrow(HikuStoreError);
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
