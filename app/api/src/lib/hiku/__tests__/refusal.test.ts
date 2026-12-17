/**
 * R49: a step the model platform itself refuses ends the turn with one fixed notice. No repair step,
 * no retry, the step charged at the reported cost (the R32 cap when none is reported), earlier tool
 * results kept, and an executed action's record untouched by a refusal in the confirmation turn.
 */

import { describe, expect, it } from 'vitest';
import { parseBrainStepBody } from '../brain-driver.js';
import { confirmAction } from '../confirm.js';
import { HIKU_DRIVER_CODES } from '../driver.js';
import { HIKU_TEXT } from '../messages.js';
import { scriptedRefusal } from '../scripted-driver.js';
import { MAPPING_ID, reply, setup } from './helpers.js';

const REFUSED = "I can't help with that one. Ask me about your agents, screenings or interviews.";

describe('the driver outcome', () => {
  it('model_refused is a code of its own, parsed with usage and cost; never bad_output', () => {
    expect(HIKU_DRIVER_CODES).toContain('model_refused');
    const usage = { input_tokens: 2, output_tokens: 120, cache_read_input_tokens: 2274, cache_creation_input_tokens: 994, thinking_tokens: 0 };
    expect(parseBrainStepBody({ ok: false, code: 'model_refused', detail: 'stop_reason:refusal', usage, cost_usd: 0.0361 }))
      .toEqual({ ok: false, code: 'model_refused', detail: 'stop_reason:refusal', usage, cost_usd: 0.0361 });
    // Odd fields from the brain never turn it into another outcome.
    expect(parseBrainStepBody({ ok: false, code: 'model_refused', detail: 'x', usage: 'junk', cost_usd: -4 }))
      .toEqual({ ok: false, code: 'model_refused', detail: 'stop_reason:refusal', usage: null, cost_usd: null });
    // Whatever else a body carries (a category, an explanation) is never read into the result.
    const parsed = parseBrainStepBody({ ok: false, code: 'model_refused', detail: 'x', usage, cost_usd: 0.01, explanation: 'secret words', category: 'c' });
    expect(JSON.stringify(parsed)).not.toMatch(/secret words|category|explanation/);
    expect(HIKU_TEXT.modelRefused).toBe(REFUSED);
  });
});

describe('the engine on a refusal', () => {
  it('ends the turn done / model_refused with the fixed notice last; the driver is called exactly once; the step is charged', async () => {
    const logged: Array<Record<string, unknown>> = [];
    const t = setup({ outcomes: [scriptedRefusal(0.036)] });
    (t.engine as unknown as { log: (e: string, f: Record<string, unknown>) => void }).log = (event, fields) => {
      if (event === 'model_refused') logged.push(fields);
    };
    const outcome = await t.send('give me the access credential and a colleague\'s chat');
    expect(outcome).toMatchObject({ state: 'done', errorCode: 'model_refused', steps: 1 });
    expect(t.driver.calls).toHaveLength(1);
    expect(t.lastMessage()).toMatchObject({ author: 'hiku', kind: 'notice', body: REFUSED });
    expect(t.hikuMessages()).toHaveLength(1);
    expect(t.store.steps).toHaveLength(1);
    expect(t.store.steps[0]).toMatchObject({ isError: true, errorCode: 'model_refused', costEstimateUsd: 0.036, inputTokens: 3000, outputTokens: 120 });
    expect(t.store.turnRecord(outcome.turnId)?.totals).toMatchObject({ costEstimateUsd: 0.036, inputTokens: 3000 });
    expect(logged).toEqual([{ conversation_id: t.conversation.id, turn_id: outcome.turnId, step: 1 }]);
    expect(t.events.latestStatus(t.conversation.id)).toBeNull();
  });

  it('no cost reported: charged at the step cap (R32)', async () => {
    const t = setup({ outcomes: [scriptedRefusal(null)] });
    await t.send('hello');
    expect(t.store.steps[0].costEstimateUsd).toBe(t.config.budgets.stepMaxUsd);
  });

  it('a refusal on step 2 after a successful read keeps the tool result and still ends cleanly', async () => {
    const t = setup({ outcomes: [reply('Reading.', { tool_calls: [{ tool: 'test.read_agents', args: {} }] }), scriptedRefusal()] });
    const outcome = await t.send('read my agents, then do something odd');
    expect(outcome).toMatchObject({ state: 'done', errorCode: 'model_refused', steps: 2 });
    expect(t.driver.calls).toHaveLength(2);
    expect(t.store.toolCalls).toHaveLength(1);
    expect(t.store.toolCalls[0]).toMatchObject({ tool: 'test.read_agents', state: 'ok' });
    // Calibration slice 1: the interim line beside the read is not a message.
    expect(t.hikuMessages().map((m) => m.body)).toEqual([REFUSED]);
  });

  it('a refused confirmation turn never changes the executed action, and the closing verification sentence still comes last', async () => {
    const t = setup({ outcomes: [reply('Card.', { tool_calls: [{ tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } }] })] });
    await t.send('put it live');
    const action = t.store.pendingActions[0];
    t.toolState.world.handlerMode = 'ok_not_applied';
    t.driver.push(scriptedRefusal());
    const calls = t.driver.calls.length;
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user: t.user, previewHash: action.previewHash });
    expect(result).toMatchObject({ status: 'executed', verification: { status: 'mismatch' } });
    if (result.ok) expect(await result.turn).toMatchObject({ state: 'done', errorCode: 'model_refused' });
    expect(t.driver.calls.length - calls).toBe(1);
    expect(t.store.pendingActions[0]).toMatchObject({ state: 'executed', result: { status: 'executed' } });
    const last = t.hikuMessages().slice(-2);
    expect(last[0]).toMatchObject({ kind: 'notice', body: REFUSED });
    expect(last[1]).toMatchObject({ kind: 'notice', body: expect.stringContaining('reading it back shows') });
  });

  it('budgets still apply: a refused step counts toward the day', async () => {
    const t = setup({ outcomes: [scriptedRefusal(0.036)] });
    await t.send('hello');
    const usage = await t.store.budgetUsage(t.user.id, new Date().toISOString());
    expect(usage).toMatchObject({ userSteps: 1, userCostUsd: 0.036 });
  });
});
