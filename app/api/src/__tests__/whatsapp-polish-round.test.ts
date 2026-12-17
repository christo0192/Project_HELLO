/**
 * M052 polish round (fix-rulings "Polish round" P1 to P5; simulation run 20261218-025240). Every person
 * and job is invented. Same safety as before: words still pass the full filter.
 */
import { describe, expect, it } from 'vitest';
import { proposeChatReply, type ChatInput } from '../integrations/whatsapp/chat.js';
import { LEXY_PROMPT_VERSION, LEXY_SYSTEM_PROMPT, buildLexyUserPrompt, proposeLexyReply, type LexyChatInput } from '../integrations/whatsapp/lexy-chat.js';
import { LEXY_FACTS, LEXY_LINK_LINE_1, LEXY_LINK_LINE_2, REPLY_ALREADY_TOMORROW, REPLY_TOMORROW, WARM_TEMPLATE_BODY, templateBodyForModelFor } from '../integrations/whatsapp/texts.js';

const HOURS = { open: '09:00', close: '21:00' };
const model = (answer: unknown) => ({ runDeepseek: async () => JSON.stringify(answer) });
const LEXY_JD = 'Inside Sales Associate, Interview Kickstart (Pune office, Kharadi). Hiring process: online interview with Lexy on Google Meet (about 20 minutes).';

function warmDeferred(say: string, last: string): ChatInput {
  return {
    job: { title: 'Business Development Associate', description: 'Bengaluru office, HSR Layout.' }, lane: 'warm', state: 'deferred',
    allowed: ['no', 'tomorrow', 'stop'], hours: HOURS,
    chat: [{ from: 'christy', text: WARM_TEMPLATE_BODY }, { from: 'candidate', text: 'call me tomorrow pls' }, { from: 'christy', text: last }, { from: 'candidate', text: say }],
  };
}
function lexy(say: string, before: LexyChatInput['chat'] = []): LexyChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: LEXY_JD }, inviteStatus: 'not_booked', approvedAnswers: [],
    chat: [{ from: 'lexy', text: templateBodyForModelFor('lexy_invite', 'Inside Sales Associate') }, ...before, { from: 'candidate', text: say }],
  };
}

describe('P1 Christy: after the tomorrow reply, a proposed tomorrow is never asked again', () => {
  it('her checked words go instead of the confirmation', async () => {
    const r = await proposeChatReply(warmDeferred('But pls try to call in the morning itself', REPLY_TOMORROW), { runner: model({ action: 'tomorrow', reply: "Got it, I'll call you tomorrow within calling hours, 9 AM to 9 PM IST. I can't fix an exact time, so please keep your phone handy." }) });
    expect(r).toEqual({ kind: 'reply', text: "Got it, I'll call you tomorrow within calling hours, 9 AM to 9 PM IST. I can't fix an exact time, so please keep your phone handy." });
  });
  it('no words: one short line, not the confirmation', async () => {
    expect(await proposeChatReply(warmDeferred('tomorrow then', REPLY_TOMORROW), { runner: model({ action: 'tomorrow', reply: '' }) }))
      .toEqual({ kind: 'reply', text: REPLY_ALREADY_TOMORROW });
  });
  it('the tap is in the chat but her tomorrow reply is still on its way (simulation C01): not asked again', async () => {
    const input = warmDeferred('Ok fine, I will tap Call me tomorrow then.', 'I can\'t fix an exact time.');
    input.chat = [...input.chat, { from: 'candidate', text: 'Call me tomorrow' }];
    expect(await proposeChatReply(input, { runner: model({ action: 'tomorrow', reply: '' }) })).toEqual({ kind: 'reply', text: REPLY_ALREADY_TOMORROW });
    expect(await proposeChatReply({ ...input, state: 'notice_sent' }, { runner: model({ action: 'tomorrow', reply: '' }) })).toEqual({ kind: 'confirm', action: 'tomorrow' });
  });
  it('a new wish on another day, later in the chat, still gets the confirmation', async () => {
    expect(await proposeChatReply(warmDeferred('actually tomorrow is bad, day after?', 'Sure, happy to help with that.'), { runner: model({ action: 'tomorrow', reply: '' }) }))
      .toEqual({ kind: 'confirm', action: 'tomorrow' });
  });
});

describe('P2, P4: facts', () => {
  it('two separate steps; which email: cannot see it, try the other ones', () => {
    expect(LEXY_FACTS).toContain("Christy's phone screening and this interview with Lexy are two separate steps of the same hiring process.");
    expect(LEXY_FACTS.join(' ')).toMatch(/cannot see or check which email address or mobile number they used[^.]*\. Suggest trying the other email addresses and the mobile number they use for job applications\./);
  });
});

describe('P3 Lexy: a link already sent is "the link I sent above", never "below" without a new link', () => {
  const sent: LexyChatInput['chat'] = [{ from: 'candidate', text: 'link?' }, { from: 'lexy', text: '(sent the booking page link)' }];
  it('the input says so when a link is among the last messages', () => {
    expect(JSON.parse(buildLexyUserPrompt(lexy('book it for me', sent))!).notes).toEqual(expect.arrayContaining([expect.stringMatching(/link I sent above/)]));
    expect(JSON.parse(buildLexyUserPrompt(lexy('how do I book?'))!)).not.toHaveProperty('notes');
    const full: LexyChatInput['chat'] = [{ from: 'lexy', text: `${LEXY_LINK_LINE_1} https://hiku.example.test/book\n${LEXY_LINK_LINE_2}` }];
    expect(JSON.parse(buildLexyUserPrompt(lexy('ok', full))!).notes).toEqual(expect.arrayContaining([expect.stringMatching(/link I sent above/)]));
  });
  it('L14: "The link is below." is dropped when a link was just sent; the rest goes', async () => {
    const r = await proposeLexyReply(lexy('book it for me please', sent), { runner: model({ action: 'send_link', reply: 'Main aapke liye booking nahi kar sakti, par aap booking page par apna time khud chun sakte hain. The link is below.' }) });
    expect(r).toEqual({ kind: 'send_link', text: 'Main aapke liye booking nahi kar sakti, par aap booking page par apna time khud chun sakte hain.' });
  });
  it('with no link yet, "below" stays (the link follows in the same turn)', async () => {
    const r = await proposeLexyReply(lexy('how do I book?'), { runner: model({ action: 'send_link', reply: 'Pick a time on the booking page, the link is below.' }) });
    expect(r).toEqual({ kind: 'send_link', text: 'Pick a time on the booking page, the link is below.' });
  });
});

describe('P5 Lexy: several questions or "what to keep ready": the true facts go with unknown', () => {
  it('the input asks for every fact she has', () => {
    expect(JSON.parse(buildLexyUserPrompt(lexy('Anything I should keep ready?'))!).notes).toEqual(expect.arrayContaining([expect.stringMatching(/every part you can/)]));
    expect(JSON.parse(buildLexyUserPrompt(lexy('How long is it? Is it in Hindi? Do I need a laptop?'))!).notes).toEqual(expect.arrayContaining([expect.stringMatching(/every part you can/)]));
    expect(LEXY_SYSTEM_PROMPT).toMatch(/"unknown"[^\n]*every true fact/);
  });
  it('version and length', () => {
    expect(LEXY_PROMPT_VERSION).toBe('wa-lexy-7');
    expect(LEXY_SYSTEM_PROMPT.length).toBeLessThanOrEqual(4000);
  });
});

describe('an approved answer about pay wins over the pay note (evaluation pay-02)', () => {
  const PAY = { question: 'What is the salary?', answer: 'The hiring team shares the salary details after the interview.' };
  const FEE = { question: 'Is there any fee?', answer: 'No, there is no fee.' };
  it('the note goes only while no approved answer covers pay', async () => {
    const { notesFor, PAY_NOTE, buildChatUserPrompt } = await import('../integrations/whatsapp/chat.js');
    const { buildLexyUserPrompt } = await import('../integrations/whatsapp/lexy-chat.js');
    expect(notesFor('salary kitna hai?', [FEE])).toEqual([PAY_NOTE]);
    expect(notesFor('salary kitna hai?', [FEE, PAY])).toBeUndefined();
    expect(buildChatUserPrompt({ ...warmDeferred('salary?', 'ok'), approvedAnswers: [PAY] })).not.toContain('you do not have the pay details here');
    const l = buildLexyUserPrompt({ ...lexy('what is the salary?'), approvedAnswers: [PAY] })!;
    expect(l).not.toContain('you do not have the pay details here');
    expect(l).toContain(PAY.answer);
  });
});
