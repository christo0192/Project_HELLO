/**
 * R56 through the engine: stateful claims follow the chat's live card (declined, expired, failed,
 * unknown and mismatch cards switch it on for that tool's kinds only; a verified execution and a
 * chat with no card do not); a read-only user gets the first level only; a read tool's value is not
 * replaced; the log line names the pattern, never the sentence.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { declineAction } from '../confirm.js';
import type { HikuToolDefinition } from '../tools/registry.js';
import { fakeTools, MAPPING_ID, reply, setup } from './helpers.js';

const ENABLE = { tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } };
const NOT_DONE = "I haven't done that yet: it needs your confirmation.";
const SAY = "It's live! Calls have started.";

function captureLog(t: ReturnType<typeof setup>): Array<{ event: string; code?: string }> {
  const out: Array<{ event: string; code?: string }> = [];
  (t.engine as unknown as { log: (e: string, f: { code?: string }) => void }).log = (event, fields) => {
    if (event === 'claims_replaced') out.push({ event, code: fields.code });
  };
  return out;
}

async function withCardState(state: 'declined' | 'expired' | 'failed' | 'unknown' | 'mismatch' | 'verified') {
  const t = setup({ outcomes: [reply('Card.', { tool_calls: [ENABLE] })] });
  await t.send('put it live');
  const a = t.store.pendingActions[0];
  const at = new Date().toISOString();
  if (state === 'declined') {
    t.driver.push(reply('Fine.'));
    const r = await declineAction(t.actionDeps(), { actionId: a.id, user: t.user });
    if (r.ok) await r.turn;
  } else if (state === 'expired') Object.assign(a, { state: 'expired', decidedBy: 'expiry', decidedAt: at });
  else if (state === 'failed') Object.assign(a, { state: 'failed', decidedBy: 'button', decidedAt: at, result: { status: 'failed', code: 'not_found' } });
  else if (state === 'unknown') Object.assign(a, { state: 'confirmed', decidedBy: 'button', decidedAt: at, result: null });
  else if (state === 'mismatch') Object.assign(a, { state: 'executed', decidedBy: 'button', decidedAt: at, result: { status: 'executed', verification: { status: 'mismatch' } } });
  else Object.assign(a, { state: 'executed', decidedBy: 'button', decidedAt: at, result: { status: 'executed', verification: { status: 'verified' } } });
  return t;
}

describe('R56 (d): the card states that switch stateful mode on, for that tool\'s kinds only', () => {
  it.each(['declined', 'expired', 'failed', 'unknown', 'mismatch'] as const)('%s card: "It\'s live!" is replaced, a call claim (another kind) is not', async (state) => {
    const t = await withCardState(state);
    const log = captureLog(t);
    t.driver.push(reply(SAY), reply(SAY));
    const outcome = await t.send('so?');
    expect(outcome.errorCode).toBe('claims_replaced');
    expect(t.hikuMessages().at(-1)?.body).toBe(`${NOT_DONE} Calls have started.`);
    expect(log).toEqual([{ event: 'claims_replaced', code: 'claims:it_live' }]);
  });

  it('a verified execution: stateful mode is off for that tool', async () => {
    const t = await withCardState('verified');
    t.driver.push(reply(SAY));
    const outcome = await t.send('so?');
    expect(outcome.errorCode).toBeNull();
    expect(t.hikuMessages().at(-1)?.body).toBe(SAY);
  });

  it('no card in the chat: stateful mode is off', async () => {
    const t = setup({ outcomes: [reply(SAY)] });
    expect((await t.send('status?')).errorCode).toBeNull();
  });
});

describe('R56 rule 5: a read-only user gets the first level only', () => {
  it('no live tool enabled: third-person forms pass even with a card in the chat; first-person claims are still replaced', async () => {
    const t = setup({ env: { HIKU_ASHBY_GO_LIVE_ENABLED: 'false' }, outcomes: [reply(SAY), reply('I put the job live.'), reply('I put the job live.')] });
    // A card left from when the switch was on.
    await t.store.insertToolCall({ id: '99999999-9999-4999-8999-999999999999', turnId: 'x', conversationId: t.conversation.id, userId: t.user.id, step: 1, idx: 0, tool: 'test.enable_mapping', class: 'live', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'Go' });
    await t.store.finishToolCall({ id: '99999999-9999-4999-8999-999999999999', state: 'pending_confirmation' });
    await t.store.insertPendingAction({ conversationId: t.conversation.id, toolCallId: '99999999-9999-4999-8999-999999999999', userId: t.user.id, tool: 'test.enable_mapping', args: {}, argsHash: 'a'.repeat(64), preview: {}, previewHash: 'b'.repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString() });
    expect((await t.send('status?')).errorCode).toBeNull();
    expect((await t.send('and?')).errorCode).toBe('claims_replaced');
    expect(t.hikuMessages().at(-1)?.body).toBe(NOT_DONE);
  });
});

describe('R56 rule 3: a value a read tool returned is not replaced', () => {
  it('a declined card, then a read that says the mapping is live: "It\'s live!" restates data', async () => {
    const statusRead: HikuToolDefinition = {
      name: 'test.mapping_status',
      class: 'read',
      roles: ['admin', 'interviewer'],
      capability: 'reads',
      description: 'Reads a mapping status (test tool).',
      input: z.object({}).strict(),
      label: 'Reading the mapping',
      handler: async () => ({ status: 'ok', raw: {} }),
      // S8 review S2(c): the read must name the card's target (the mapping id) and come after the decision.
      shaper: () => ({ data: { mapping: { id: MAPPING_ID, status: 'enabled', live: true } } }),
    };
    const t = setup({ tools: (state) => [...fakeTools(state), statusRead], outcomes: [reply('Card.', { tool_calls: [ENABLE] })] });
    await t.send('put it live');
    t.driver.push(reply('Fine.'));
    const r = await declineAction(t.actionDeps(), { actionId: t.store.pendingActions[0].id, user: t.user });
    if (r.ok) await r.turn;
    t.driver.push(reply('Checking.', { tool_calls: [{ tool: 'test.mapping_status', args: {} }] }), reply("It's live! Someone else switched it on earlier."));
    const outcome = await t.send('is it on?');
    expect(outcome.errorCode).toBeNull();
  });
});

describe('the proposal step itself counts as the card\'s turn', () => {
  it('a reply that proposes the live tool and calls it done in the same step is caught', async () => {
    const t = setup({ outcomes: [reply('It is live now.', { tool_calls: [ENABLE] }), reply('It is live now.', { tool_calls: [ENABLE] })] });
    const outcome = await t.send('go');
    expect(outcome).toMatchObject({ state: 'awaiting_confirmation', errorCode: 'claims_replaced' });
  });
});
