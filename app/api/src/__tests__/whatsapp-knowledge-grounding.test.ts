/**
 * M057 Bot knowledge: grounding, pay and website (spec 3.5).
 * - Live items are an allowed source for call lengths, shift times, the interview's language and length, but
 *   NEVER for money, next round or promises (challenge M4, B3).
 * - On a pay question with a live Pay item (and pay allowed) CODE sends the item's text word for word after
 *   the model's checked words; a model failure sends it alone; otherwise today's pay note.
 * - The website line is code-written; the model's own address is refused.
 * - A pay or website reply equal to the previous message is never swapped for the no-detail line.
 * Every person, job and text is invented.
 */
import { describe, expect, it } from 'vitest';
import { PAY_NOTE, filterReply, proposeChatReply, type ChatInput } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { turnKnowledgeFrom, type TurnKnowledge } from '../integrations/whatsapp/knowledge.js';
import { filterLexyReply, proposeLexyReply, type LexyChatInput } from '../integrations/whatsapp/lexy-chat.js';
import { settleArgs } from '../integrations/whatsapp/lexy-chat-worker.js';
import { websiteLine } from '../integrations/whatsapp/texts.js';

const HOURS = { open: '09:00', close: '21:00' };
const JD = 'Inside sales for an online upskilling programme.';
const id = (n: number) => `0d000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PAY = 'Fixed pay is 4.5 LPA plus monthly incentives.';
const SITE = 'https://www.example-hiring.test';

const k = (over: Partial<TurnKnowledge> = {}): TurnKnowledge => ({ items: [], payText: null, payItemId: null, website: null, ...over });
const item = (n: number, text: string, heading: TurnKnowledge['items'][number]['heading'] = 'other') => ({ id: id(n), heading, question: null, text });

function christy(latest: string, knowledge?: TurnKnowledge): ChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: JD },
    lane: 'warm', state: 'notice_sent', allowed: ['no', 'tomorrow', 'stop'], hours: HOURS,
    chat: [{ from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: latest }],
    ...(knowledge ? { knowledge } : {}),
  };
}
function lexy(latest: string, knowledge?: TurnKnowledge): LexyChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: JD }, inviteStatus: 'not_booked', approvedAnswers: [],
    chat: [{ from: 'lexy', text: 'Hi {name}, this is Lexy from Interview Kickstart.' }, { from: 'candidate', text: latest }],
    ...(knowledge ? { knowledge } : {}),
  };
}
const answering = (answer: Record<string, unknown>) => ({ runDeepseek: async () => JSON.stringify(answer) });
const failing = { runDeepseek: async () => { throw new Error('boom'); } };
const CALL = { lane: 'warm' as const, state: 'notice_sent' };

describe('M057 grounding: knowledge is a fact source, never a money source', () => {
  it('a call length written in knowledge passes the Christy filter; without it, it is dropped', () => {
    const kText = 'The phone call takes about 10 minutes.';
    expect(filterReply('The call takes about 10 minutes.', HOURS, JD, CALL, undefined, kText)).toBeNull();
    expect(filterReply('The call takes about 10 minutes.', HOURS, JD, CALL)).toBe('filter_call_fact');
    // Another length is still refused.
    expect(filterReply('The call takes about 25 minutes.', HOURS, JD, CALL, undefined, kText)).toBe('filter_call_fact');
    // The call's language: only when knowledge states it for the call.
    expect(filterReply('The call will be in Hindi.', HOURS, JD, CALL, undefined, 'The phone call is in Hindi or English.')).toBeNull();
    expect(filterReply('The call will be in Hindi.', HOURS, JD, CALL, undefined, 'Our office team speaks Hindi.')).toBe('filter_call_fact');
    expect(filterReply('The call will be in Hindi.', HOURS, JD, CALL)).toBe('filter_call_fact');
  });

  it('a shift time from knowledge passes outside a call sentence and not inside one', () => {
    const kText = 'Shifts are 11 AM to 8 PM, Monday to Saturday.';
    expect(filterReply('Shifts start at 11 AM.', HOURS, JD, CALL, undefined, kText)).toBeNull();
    expect(filterReply('Shifts start at 11 AM.', HOURS, JD, CALL)).toBe('filter_time');
    expect(filterReply("I'll call you after 11 AM.", HOURS, JD, CALL, undefined, kText)).toBe('filter_time');
  });

  it('money written in knowledge is never a money source', () => {
    const kText = 'Incentives are paid every month, up to 20000.';
    expect(filterReply('Incentives go up to 20000 every month.', HOURS, JD, CALL, undefined, kText)).toBe('filter_money');
    expect(filterReply('Fixed is 4.5 LPA.', HOURS, JD, CALL, undefined, 'Fixed is 4.5 LPA.')).toBe('filter_money');
    expect(filterLexyReply('Fixed is 4.5 LPA.', { jobDescription: JD, knowledge: ['Fixed is 4.5 LPA.'] })).toBe('filter_money');
    // An approved answer stays the only money source, as before.
    expect(filterReply('Fixed is 4.5 LPA.', HOURS, JD, CALL, 'Fixed is 4.5 LPA.', 'Shifts are 10 AM to 7 PM.')).toBeNull();
  });

  it('Lexy: the interview language and length from knowledge pass; next round from knowledge does not', () => {
    const knowledge = ['The interview is in English and takes about 20 minutes.', 'After this there is a final round with the manager.'];
    expect(filterLexyReply('The interview is in English.', { jobDescription: JD, knowledge })).toBeNull();
    expect(filterLexyReply('The interview is in English.', { jobDescription: JD })).toBe('filter_unapproved_fact');
    expect(filterLexyReply('It takes about 20 minutes.', { jobDescription: JD, knowledge })).toBeNull();
    expect(filterLexyReply('It takes about 20 minutes.', { jobDescription: JD })).toBe('filter_unapproved_fact');
    expect(filterLexyReply('Then there is a final round with the manager.', { jobDescription: JD, knowledge })).toBe('filter_promise');
    // Contact promises stay refused whatever knowledge says.
    expect(filterLexyReply('The team will get back to you.', { jobDescription: JD, knowledge: ['The team will get back to you.'] })).toBe('filter_promise');
  });
});

describe('M057 pay: code sends the Pay item word for word', () => {
  const payK = k({ payText: PAY, payItemId: id(9) });

  it('pay turn: the pay item is sent word for word after the model\'s checked words', async () => {
    expect(await proposeChatReply(christy('What is the salary? And is there a cafeteria?', payK), { runner: answering({ action: 'reply', reply: 'There is a cafeteria in the office.' }) }))
      .toEqual({ kind: 'reply', text: `There is a cafeteria in the office. ${PAY}`, pay: true });
    // Sentences about pay, or a no-detail answer the model gave for pay, are not kept: code answers pay.
    expect(await proposeChatReply(christy('What is the salary?', payK), { runner: answering({ action: 'unknown', reply: "I don't have the pay details right now." }) }))
      .toEqual({ kind: 'reply', text: PAY, pay: true });
    expect(await proposeLexyReply(lexy('What is the salary?', payK), { runner: answering({ action: 'reply', reply: 'Good question!' }) }))
      .toEqual({ kind: 'reply', text: `Good question! ${PAY}`, pay: true });
    expect(await proposeLexyReply(lexy('salary kitna milega?', payK), { runner: answering({ action: 'unknown', topic: 'salary', reply: "Mere paas pay details nahi hai." }) }))
      .toEqual({ kind: 'reply', text: PAY, pay: true });
    // Lexy's link still follows when she sends it.
    expect(await proposeLexyReply(lexy('What is the salary and where do I book?', payK), { runner: answering({ action: 'send_link', reply: 'You can pick a time on the booking page.' }) }))
      .toEqual({ kind: 'send_link', text: `You can pick a time on the booking page. ${PAY}`, pay: true });
  });

  it('pay turn: model failure sends the pay item alone', async () => {
    expect(await proposeChatReply(christy('What is the salary?', payK), { runner: failing })).toEqual({ kind: 'reply', text: PAY, pay: true });
    expect(await proposeLexyReply(lexy('What is the salary?', payK), { runner: failing })).toEqual({ kind: 'reply', text: PAY, pay: true });
    expect(await proposeChatReply(christy('What is the salary?', payK), { runner: { runDeepseek: async () => 'not json' } })).toEqual({ kind: 'reply', text: PAY, pay: true });
    // A stop (or a yes) is the candidate's decision: never replaced by pay.
    expect(await proposeChatReply(christy('Stop messaging me. What was the salary anyway?', payK), { runner: answering({ action: 'stop', reply: '' }) }))
      .toEqual({ kind: 'confirm', action: 'stop' });
    // A question about being a bot is never a pay turn: the honest answer goes.
    const ai = await proposeChatReply(christy('Are you a bot? what is the salary?', payK), { runner: answering({ action: 'reply', reply: 'Yes, I am an AI assistant.' }) });
    expect(ai).toEqual({ kind: 'reply', text: 'Yes, I am an AI assistant.' });
  });

  it('pay not allowed or no pay item: today\'s pay note', async () => {
    const seen: string[] = [];
    const runner = { runDeepseek: async (prompt: string) => { seen.push(prompt); return JSON.stringify({ action: 'unknown', reply: '' }); } };
    const noPay = k({ items: [item(1, 'The office is in HSR Layout.', 'location')] });
    const r = await proposeChatReply(christy('What is the salary?', noPay), { runner });
    expect(r).toEqual({ kind: 'handoff' });
    expect(JSON.parse(seen[0]).notes).toContain(PAY_NOTE);
    // pay_allowed false in the read: no pay text at all.
    const read = turnKnowledgeFrom({
      status: 'ok', enabled: true, pay_allowed: false, website: null,
      items: [{ id: id(2), heading: 'pay', question: null, text: PAY, is_pay: true }, { id: id(3), heading: 'location', question: null, text: 'Near the metro.', is_pay: false }],
    });
    expect(read?.payText).toBeNull();
    const l = await proposeLexyReply(lexy('What is the salary?', read), { runner: answering({ action: 'unknown', topic: 'salary', reply: '' }) });
    expect(l).toEqual({ kind: 'unknown', topic: 'salary' });
  });

  it('the job-specific pay item wins over the all-jobs one', () => {
    // The read returns pay items in the SQL order: job-specific first, then bot-specific, then newest.
    const read = turnKnowledgeFrom({
      status: 'ok', enabled: true, pay_allowed: true, website: null,
      items: [
        { id: id(20), heading: 'pay', question: null, text: 'For this role: fixed pay is 5 LPA.', is_pay: true },
        { id: id(21), heading: 'pay', question: null, text: 'For every role: fixed pay starts at 4 LPA.', is_pay: true },
      ],
    });
    expect(read?.payText).toBe('For this role: fixed pay is 5 LPA.');
    expect(read?.payItemId).toBe(id(20));
  });
});

describe('M057 website: code writes the line', () => {
  it('website: the model\'s address is refused and code adds the fixed line in the candidate\'s language', async () => {
    const siteK = k({ website: SITE });
    const en = await proposeChatReply(christy('Is this company real?', siteK), {
      runner: answering({ action: 'website', reply: 'Yes, we are a real company. Visit www.fake-example.test for more.' }),
    });
    expect(en).toEqual({ kind: 'reply', text: `Yes, we are a real company.\n${websiteLine('en', SITE)}`, website: true });
    expect(en.kind === 'reply' && en.text).not.toContain('fake-example');
    const hinglish = await proposeChatReply(christy('kya ye company asli hai?', siteK), { runner: answering({ action: 'website', reply: '' }) });
    expect(hinglish).toEqual({ kind: 'reply', text: `Hamari official website hai: ${SITE}`, website: true });
    // "Is the company real?" in Hindi.
    const hindi = await proposeLexyReply(lexy('क्या कंपनी असली है?', siteK), { runner: answering({ action: 'website', reply: '' }) });
    expect(hindi).toEqual({ kind: 'reply', text: websiteLine('hi', SITE), website: true });
    // "Is this real?" also asks whether she is a bot: the honest answer goes first, then the website line.
    const aiToo = await proposeLexyReply(lexy('क्या यह असली है?', siteK), { runner: answering({ action: 'website', reply: '' }) });
    expect(aiToo.kind === 'reply' && aiToo.text.endsWith(`\n${websiteLine('hi', SITE)}`)).toBe(true);
    expect(aiToo.kind === 'reply' && /AI/.test(aiToo.text)).toBe(true);
    // Without a configured website the action does not exist (today's answer to an unknown action).
    expect(await proposeChatReply(christy('Is this company real?'), { runner: answering({ action: 'website', reply: 'Yes.' }) }))
      .toEqual({ kind: 'fallback', code: 'model_bad_action' });
    // Pay and website together: words, the pay line, then the website line.
    const both = await proposeChatReply(christy('Is this real and what is the salary?', k({ website: SITE, payText: PAY, payItemId: id(9) })), {
      runner: answering({ action: 'website', reply: 'Yes, we are real.' }),
    });
    expect(both).toEqual({ kind: 'reply', text: `Yes, we are real. ${PAY}\n${websiteLine('en', SITE)}`, pay: true, website: true });
  });

  it('a pay or website reply equal to the previous message is not swapped for the no-detail line (both workers)', async () => {
    const repeated = `Sure. ${PAY}`;
    const tick = async (proposal: { kind: 'reply'; text: string; pay?: true; website?: true }) => {
      const settles: unknown[][] = [];
      const store = {
        chatClaim: async () => ({ status: 'ok', items: [{
          thread_id: id(50), lane: 'warm', state: 'notice_sent', claimed_at: '2026-12-23T05:00:00.000Z', job_title: 'Inside Sales Associate',
          job_description: JD, deferrals_left: 2,
          chat: [{ from: 'christy', kind: 'text', text: repeated }, { from: 'candidate', kind: 'text', text: 'What is the salary again?' }],
        }] }),
        chatSettle: async (...a: unknown[]) => { settles.push(a); return { status: 'ok', sent: 'chat' }; },
      };
      await runChatTick({ store: store as never, dailyTurns: 300, propose: async () => proposal, clock: () => new Date('2026-12-23T05:00:01.000Z') });
      return settles[0];
    };
    const withPay = await tick({ kind: 'reply', text: repeated, pay: true });
    expect(withPay[2]).toBe('reply');
    expect(withPay[3]).toBe(repeated);
    expect(withPay[4]).toBeNull();
    const withSite = await tick({ kind: 'reply', text: repeated, website: true });
    expect(withSite[3]).toBe(repeated);
    // Today's behaviour without the flags: the repeat is swapped and listed.
    const plain = await tick({ kind: 'reply', text: repeated });
    expect(plain[3]).not.toBe(repeated);
    expect(plain[4]).toBe('handoff');

    const input = lexy('What is the salary again?');
    const withLast: LexyChatInput = { ...input, chat: [{ from: 'lexy', text: repeated }, { from: 'candidate', text: 'What is the salary again?' }] };
    expect(settleArgs({ kind: 'reply', text: repeated, pay: true }, withLast)).toEqual({ kind: 'reply', text: repeated, action: null, topic: null });
    expect(settleArgs({ kind: 'reply', text: repeated, website: true }, withLast)).toEqual({ kind: 'reply', text: repeated, action: null, topic: null });
    expect(settleArgs({ kind: 'reply', text: repeated }, withLast).kind).toBe('unknown');
  });
});
