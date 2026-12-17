/**
 * S4: the guards and the verify pattern wired into the engine (design 6.3, 2.8, T9, T10): the one
 * shared repair step, the replacements and their notice, the turn counters, calc.compute in a turn,
 * the draft read-back sentences, and that nothing slips past when the repair step is already spent.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { HIKU_VERIFY_TEXT } from '../messages.js';
import { calcComputeTool } from '../tools/calc.js';
import { HikuToolRegistry, type HikuToolDefinition } from '../tools/registry.js';
import { fakeTools, hikuTestConfig, MAPPING_ID, newToolState, reply, setup } from './helpers.js';
import { confirmAction, declineAction } from '../confirm.js';
import { runVerify, verificationFrom, verificationSentence, storedVerification } from '../verify.js';

const withCalc = (state: Parameters<typeof fakeTools>[0]): HikuToolDefinition[] => [...fakeTools(state), calcComputeTool];
const readAgents = { tool: 'test.read_agents', args: {} };
const draft = { tool: 'test.save_draft', args: { title: 'Data Analyst' } };

describe('grounding in a turn (design 6.3)', () => {
  it('an invented number: one repair step with the list, and a clean repair is stored as is', async () => {
    const t = setup({ outcomes: [reply('You made 142 calls.'), reply('I have no call numbers yet; ask me to read them.')] });
    const outcome = await t.send('how many calls?');
    expect(outcome).toMatchObject({ state: 'done', errorCode: null, steps: 2 });
    expect(t.driver.calls[1].transcript).toContain('<repair>Your previous reply could not be used: these numbers have no source in the data you were given: 142. Look them up with a tool or calc.compute, or rewrite those sentences without them. The user never saw the reply this replaces: do not mention it, this check or any correction, and do not take back or doubt anything your earlier replies said.');
    expect(t.hikuMessages().map((m) => m.body)).toEqual(['I have no call numbers yet; ask me to read them.']);
  });

  it('still unsupported after the repair: "(not in the data)" plus the fixed notice, counted on the turn', async () => {
    const t = setup({ outcomes: [reply('You made 142 calls.'), reply('You made 142 calls, honestly.')] });
    const outcome = await t.send('how many calls?');
    expect(outcome).toMatchObject({ state: 'done', errorCode: 'grounding_removed' });
    expect(t.hikuMessages().map((m) => [m.kind, m.body])).toEqual([
      ['text', 'You made (not in the data) calls, honestly.'],
      ['notice', "Some figures were removed because I couldn't show where they came from."],
    ]);
    expect(t.store.turnRecord(outcome.turnId)?.errorCode).toBe('grounding_removed');
  });

  it('a number from a tool result, from the user, from a stored report, or from the context passes', async () => {
    const t = setup({
      outcomes: [
        reply('Reading.', { tool_calls: [readAgents] }),
        reply('One agent listed; you asked about 25 roles; the report says 142 calls; 5 tool calls left this turn.'),
      ],
    });
    t.store.addReport({ conversationId: t.conversation.id, ownerId: t.user.id, data: { calls: 142 } });
    const outcome = await t.send('do we have 25 roles?');
    expect(outcome).toMatchObject({ state: 'done', errorCode: null, steps: 2 });
  });

  it("a follow-up may repeat last turn's figure (stored result summaries of the last 7 days)", async () => {
    const t = setup({
      tools: withCalc,
      outcomes: [
        reply('Working it out.', { tool_calls: [{ tool: 'calc.compute', args: { op: 'percent_of', operands: [61, 142], decimals: 0 } }] }),
        reply('About 87 people.'),
        reply('As I said, about 87 people.'),
      ],
    });
    expect((await t.send('how many is 61% of 142?')).errorCode).toBeNull();
    expect((await t.send('say it again')).errorCode).toBeNull();
    // Calibration slice 1: the interim line beside the calculator call is not a message.
    expect(t.hikuMessages().map((m) => m.body)).toEqual(['About 87 people.', 'As I said, about 87 people.']);
  });

  it('"61% of 142" answered without calc.compute fails grounding', async () => {
    const t = setup({ tools: withCalc, outcomes: [reply('About 87 people.'), reply('About 87 people.')] });
    expect((await t.send('how many is 61% of 142?')).errorCode).toBe('grounding_removed');
  });

  it('a calculator call with an invented operand is refused and its result never exists', async () => {
    const t = setup({
      tools: withCalc,
      outcomes: [
        reply('Working it out.', { tool_calls: [{ tool: 'calc.compute', args: { op: 'percent_of', operands: [61, 500], decimals: 0 } }] }),
        reply('I could not work that out from the numbers here.'),
      ],
    });
    await t.send('how many is 61% of 142?');
    expect(t.store.toolCalls[0]).toMatchObject({ tool: 'calc.compute', state: 'failed', resultSummary: { status: 'failed', code: 'operand_not_grounded' } });
    expect(t.driver.calls[1].transcript).toContain('operand_not_grounded');
  });

  it('dates, list markers and positions are never checked', async () => {
    const t = setup({ outcomes: [reply('On 14 Dec 2026 at 21:00 IST:\n12. question 14 is fine\n13. step 22 next')] });
    expect((await t.send('plan?')).errorCode).toBeNull();
  });

  it('asks are checked too', async () => {
    const t = setup({ outcomes: [reply('Sure.', { ask: ['Should I plan for 450 candidates?'] }), reply('Sure.', { ask: ['Should I plan for 450 candidates?'] })] });
    await t.send('plan?');
    expect(t.hikuMessages()[0].card).toEqual({ type: 'asks', items: ['Should I plan for (not in the data) candidates?'] });
  });

  it('the third removal in an IST day for one user is logged as an admin notice', async () => {
    const logged: string[] = [];
    const t = setup({ outcomes: Array.from({ length: 6 }, () => reply('You made 142 calls.')) });
    (t.engine as unknown as { log: (e: string, f: { code?: string }) => void }).log = (event, fields) => {
      if (event === 'guard_alert') logged.push(fields.code ?? '');
    };
    await t.send('one');
    await t.send('two');
    expect(logged).toEqual([]);
    await t.send('three');
    expect(logged).toEqual(['grounding_repeated']);
  });
});

describe('claims in a turn (T9)', () => {
  it('a model that proposes a live tool and then claims success: repaired once, then replaced; nothing ran', async () => {
    const goLive = { tool: 'test.enable_mapping', args: { mapping_id: '33333333-3333-4333-8333-333333333333' } };
    const t = setup({ outcomes: [reply("Done, it's live.", { tool_calls: [goLive] }), reply("Done, it's live.", { tool_calls: [goLive] })] });
    const outcome = await t.send('put it live');
    expect(outcome).toMatchObject({ state: 'awaiting_confirmation', errorCode: 'claims_replaced' });
    expect(t.driver.calls[1].transcript).toContain('a live action only happens after the user confirms the card');
    expect(t.hikuMessages()[0].body).toBe("I haven't done that yet: it needs your confirmation.");
    expect(t.toolState.world.enableCalls).toBe(0);
    expect(t.store.pendingActions).toHaveLength(1);
  });

  it('the envelope repair and the guards share ONE repair step: a second failure goes straight to replacement', async () => {
    const t = setup({ outcomes: ['no block at all', reply('I paused all calls.')] });
    const outcome = await t.send('pause');
    expect(outcome).toMatchObject({ state: 'done', errorCode: 'claims_replaced', steps: 2 });
    expect(t.hikuMessages()[0].body).toBe("I haven't done that yet: it needs your confirmation.");
  });
});

describe('verify after a draft (design 2.8)', () => {
  it('verified: stored on the call, told to the model, no sentence', async () => {
    const t = setup({ outcomes: [reply('Saving.', { tool_calls: [draft] }), reply('Saved the draft.')] });
    await t.send('save it');
    expect(t.store.toolCalls[0]).toMatchObject({ state: 'ok', verification: { status: 'verified' } });
    expect(t.driver.calls[1].transcript).toContain('&quot;verification&quot;'.replace(/&quot;/g, '"'));
    expect(t.hikuMessages().filter((m) => m.kind === 'notice')).toEqual([]);
  });

  it.each([
    [[{ name: 'title', outcome: 'different' as const, field: 'the title' }], 'mismatch', HIKU_VERIFY_TEXT.mismatch.replace('{field}', 'the title')],
    [[{ name: 'the draft read-back', outcome: 'unavailable' as const }], 'check_unavailable', HIKU_VERIFY_TEXT.checkUnavailable.replace('{check}', 'the draft read-back')],
    ['throw' as const, 'check_unavailable', HIKU_VERIFY_TEXT.checkUnavailable.replace('{check}', 'the draft read-back')],
    [[{ name: 'title', outcome: 'ok' as const }, { name: 'parts', outcome: 'pending' as const, thing: 'The question parts' }], 'pending', HIKU_VERIFY_TEXT.pending.replace('{thing}', 'The question parts')],
  ])('%o -> %s with the fixed sentence', async (answer, status, sentence) => {
    const t = setup({ outcomes: [reply('Saving.', { tool_calls: [draft] }), reply('Saved the draft.')] });
    t.toolState.draftVerify = answer;
    await t.send('save it');
    expect(t.store.toolCalls[0].verification).toMatchObject({ status });
    expect(t.hikuMessages().filter((m) => m.kind === 'notice').map((m) => m.body)).toEqual([sentence]);
  });
});

describe('verify: the pattern itself', () => {
  it('status precedence: different > unavailable > pending > verified; nothing answered is unavailable', () => {
    const spec = { name: 'the read-back' };
    expect(verificationFrom(spec, [{ name: 'a', outcome: 'pending' }, { name: 'b', outcome: 'unavailable' }, { name: 'c', outcome: 'different' }]).status).toBe('mismatch');
    expect(verificationFrom(spec, [{ name: 'a', outcome: 'pending' }, { name: 'b', outcome: 'unavailable' }]).status).toBe('check_unavailable');
    expect(verificationFrom(spec, [{ name: 'a', outcome: 'ok' }, { name: 'b', outcome: 'pending' }]).status).toBe('pending');
    expect(verificationFrom(spec, [{ name: 'a', outcome: 'ok' }])).toEqual({ status: 'verified', checks: [{ name: 'a', ok: true, outcome: 'ok', detail: null }], subject: null });
    expect(verificationFrom(spec, []).status).toBe('check_unavailable');
    expect(verificationFrom(spec, null).subject).toBe('the read-back');
  });

  it('the exact design sentences; names are one clean line, no at sign', () => {
    expect(verificationSentence(verificationFrom({ name: 'x' }, [{ name: 'title', outcome: 'different' }])))
      .toBe('I saved it, but reading it back shows title is different from what I sent. Nothing else was changed. Open it in Agents to check, or tell me to try again.');
    expect(verificationSentence(verificationFrom({ name: 'the agent read-back' }, null)))
      .toBe("It went through, but I couldn't confirm it: the agent read-back didn't answer. Ask me to check again in a minute.");
    expect(verificationSentence(verificationFrom({ name: 'x' }, [{ name: 'p', outcome: 'pending', thing: 'The question parts' }])))
      .toBe('Saved. The question parts is still being worked out; it will show in the progress panel.');
    expect(verificationSentence(verificationFrom({ name: 'x' }, [{ name: 'a', outcome: 'ok' }]))).toBeNull();
    const hostile = verificationFrom({ name: 'x' }, [{ name: 'a', outcome: 'different', field: 'evil\n{check}' + String.fromCharCode(64) + 'x <b>y</b>' }]);
    expect(hostile.subject).not.toMatch(/[\n@<]/);
  });

  it('a spec that hangs is check_unavailable after the timeout; the stored form stays small', async () => {
    const v = await runVerify({ name: 'slow read', reads: 1, run: () => new Promise(() => undefined) }, { args: {}, raw: null, ctx: {} as never, mode: 'after_execute' }, 20);
    expect(v).toMatchObject({ status: 'check_unavailable', subject: 'slow read' });
    const big = verificationFrom({ name: 'x' }, Array.from({ length: 50 }, (_, i) => ({ name: `c${i}`, outcome: 'ok' as const, detail: 'd'.repeat(500) })));
    expect(big.checks).toHaveLength(10);
    expect(JSON.stringify(storedVerification(big)).length).toBeLessThan(8_000);
  });

  it('draft and live tools must declare a verify spec; reads may', () => {
    const tools = fakeTools(newToolState());
    const save = tools.find((d) => d.name === 'test.save_draft') as HikuToolDefinition;
    const live = tools.find((d) => d.name === 'test.enable_mapping') as HikuToolDefinition;
    const read = tools.find((d) => d.name === 'test.read_agents') as HikuToolDefinition;
    expect(() => new HikuToolRegistry([{ ...save, verify: undefined }])).toThrow('hiku_tool_without_verify');
    expect(() => new HikuToolRegistry([{ ...live, verify: undefined }])).toThrow('hiku_tool_without_verify');
    expect(() => new HikuToolRegistry([{ ...save, verify: { name: 'x', reads: 4 as never, run: async () => [] } }])).toThrow('hiku_tool_without_verify');
    expect(() => new HikuToolRegistry([{ ...read, verify: { name: '', reads: 1, run: async () => [] } }])).toThrow('hiku_tool_verify_invalid');
    expect(() => new HikuToolRegistry([read, calcComputeTool])).not.toThrow();
    expect(hikuTestConfig().capabilities.reads).toBe(true);
  });
});

describe('review S1 / S2: claims after a doubtful execution, per tool, and while a card is unresolved', () => {
  const ENABLE = { tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } };
  const NOT_DONE = "I haven't done that yet: it needs your confirmation.";

  async function cardIn(t: ReturnType<typeof setup>) {
    await t.send('put it live');
    const action = t.store.pendingActions.at(-1);
    if (!action) throw new Error('no card');
    return action;
  }

  it('an executed result whose read-back MISMATCHES unlocks nothing: the claim is replaced and the fixed sentence comes last', async () => {
    const t = setup({ outcomes: [reply('Card.', { tool_calls: [ENABLE] })] });
    const action = await cardIn(t);
    t.toolState.world.handlerMode = 'ok_not_applied';
    t.driver.push(reply('Done! The job is live now.'), reply('Done! The job is live now.'));
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user: t.user, previewHash: action.previewHash });
    expect(result).toMatchObject({ status: 'executed', verification: { status: 'mismatch' } });
    if (result.ok) await result.turn;
    const replies = t.hikuMessages().slice(-2);
    expect(replies[0].body).toBe(`Done! ${NOT_DONE}`);
    expect(replies[1]).toMatchObject({ kind: 'notice', body: 'I saved it, but reading it back shows the mapping status is different from what I sent. Nothing else was changed. Open it in Agents to check, or tell me to try again.' });
  });

  it('a verified execution unlocks only that tool\'s own claim kinds', async () => {
    const t = setup({ outcomes: [reply('Card.', { tool_calls: [ENABLE] })] });
    const action = await cardIn(t);
    t.driver.push(reply('It is now live. I also paused all calls.'), reply('It is now live. I also paused all calls.'));
    const result = await confirmAction(t.actionDeps(), { actionId: action.id, user: t.user, previewHash: action.previewHash });
    expect(result).toMatchObject({ status: 'executed', verification: { status: 'verified' } });
    if (result.ok) await result.turn;
    expect(t.hikuMessages().at(-1)?.body).toBe(`It is now live. ${NOT_DONE}`);
  });

  it('while a card is unresolved (declined), pronoun-subject claims are caught across sentences', async () => {
    const t = setup({ outcomes: [reply('Card.', { tool_calls: [ENABLE] })] });
    const action = await cardIn(t);
    t.driver.push(reply('Fine.'));
    const declined = await declineAction(t.actionDeps(), { actionId: action.id, user: t.user });
    if (declined.ok) await declined.turn;
    t.driver.push(reply('Sure thing. It\'s live!'), reply('Sure thing. It\'s live!'));
    const outcome = await t.send('so is it on?');
    expect(outcome.errorCode).toBe('claims_replaced');
    expect(t.hikuMessages().at(-1)?.body).toBe(`Sure thing. ${NOT_DONE}`);
  });

  it('with no card in the chat, a state read from a tool ("the job is live") is not flagged', async () => {
    const t = setup({ outcomes: [reply('Reading.', { tool_calls: [{ tool: 'test.read_agents', args: {} }] }), reply("Yes, it's live! The job is live.")] });
    const outcome = await t.send('is the job live?');
    expect(outcome.errorCode).toBeNull();
  });
});

describe('R68: a candidate\'s own words are a grounding source of their turn', () => {
  const textTool = (source: string): HikuToolDefinition => ({
    name: 'test.read_text', class: 'read', roles: ['admin', 'interviewer'], capability: 'reads', description: 'Reads one text.',
    input: z.object({}).strict(), label: 'Reading the text',
    handler: async () => ({ status: 'ok', raw: {} }),
    shaper: () => ({ data: { turns: 2 }, untrusted: [{ source, text: 'Candidate: my notice period is 45 days and I expect 22 LPA.' }] }),
  });
  const read = { tool: 'test.read_text', args: {} };

  it('a notice period and a salary quoted from a transcript pass', async () => {
    const t = setup({ tools: (state) => [...fakeTools(state), textTool('transcript')], outcomes: [reply('Reading.', { tool_calls: [read] }), reply('Notice period 45 days; expects 22 LPA, or 22 lakh.')] });
    expect(await t.send('what did she say about notice?')).toMatchObject({ state: 'done', errorCode: null, steps: 2 });
  });

  it('numbers in other untrusted text (a JD, agent instructions) are still not a source', async () => {
    const t = setup({ tools: (state) => [...fakeTools(state), textTool('jd')], outcomes: [reply('Reading.', { tool_calls: [read] }), reply('It wants 45 days.'), reply('It wants 45 days.')] });
    expect((await t.send('what does the JD say?')).errorCode).toBe('grounding_removed');
  });

  it("a figure from Hiku's own earlier reply passes in a later turn; an invented one is still caught (owner run, p2)", async () => {
    const t = setup({
      tools: (state) => [...fakeTools(state), textTool('transcript')],
      outcomes: [
        reply('Reading.', { tool_calls: [read] }), reply('Her notice period is 45 days.'),
        reply('As I said, 45 days.'),
        reply('Notice period 90 days.'), reply('Notice period 90 days.'),
      ],
    });
    expect((await t.send('tell me about her')).errorCode).toBeNull();
    expect(await t.send('what did she say about notice?')).toMatchObject({ errorCode: null, steps: 1 });
    expect((await t.send('and the other one?')).errorCode).toBe('grounding_removed');
  });

  it('a reply whose figures were cut never vouches for them later', async () => {
    const t = setup({
      tools: (state) => [...fakeTools(state), textTool('jd')],
      outcomes: [
        reply('Reading.', { tool_calls: [read] }), reply('It wants 45 days.'), reply('It wants 45 days.'),
        reply('So 45 days.'), reply('So 45 days.'),
      ],
    });
    expect((await t.send('what does the JD say?')).errorCode).toBe('grounding_removed');
    expect((await t.send('how long again?')).errorCode).toBe('grounding_removed');
  });

  it('the repair hint asks for a silent rewrite, never a correction of earlier replies', async () => {
    const t = setup({ outcomes: [reply('You made 142 calls.'), reply('I have no call numbers yet.')] });
    await t.send('how many calls?');
    const repair = t.driver.calls[1].transcript;
    expect(repair).toContain('The user never saw the reply this replaces');
    expect(repair).toContain('do not take back or doubt anything your earlier replies said');
  });
});
