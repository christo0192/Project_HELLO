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
import { PAY_NOTE, asksForPay, filterReply, proposeChatReply, type ChatInput } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { KNOWLEDGE_PAY_SENT_NOTE, turnKnowledgeFrom, type TurnKnowledge } from '../integrations/whatsapp/knowledge.js';
import { filterLexyReply, proposeLexyReply, type LexyChatInput } from '../integrations/whatsapp/lexy-chat.js';
import { settleArgs } from '../integrations/whatsapp/lexy-chat-worker.js';
import { bookingDomainLine, websiteLine } from '../integrations/whatsapp/texts.js';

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

  it('fix round (review B1): money written in ANY knowledge item is never a money source, for either bot', () => {
    // The review's two knowledge sentences (saved under a non-Pay heading before the save check was widened).
    for (const [kText, replies] of [
      ['Freshers get 30,000 to 35,000.', ['Freshers ko 30,000 se 35,000 milega.', 'You will get 30,000 to 35,000 every month.']],
      ['New joiners start with 28000 to 32000.', ['Aapko har mahine 28000 se 32000 milenge.']],
    ] as const) {
      for (const reply of replies) {
        expect([reply, filterReply(reply, HOURS, JD, CALL, undefined, kText)]).toEqual([reply, 'filter_money']);
        expect([reply, filterLexyReply(reply, { jobDescription: JD, knowledge: [kText] })]).toEqual([reply, 'filter_money']);
      }
    }
    // A non-money number from knowledge is still fine in a sentence that is not about money.
    expect(filterReply('We have 1500 learners on the programme.', HOURS, JD, CALL, undefined, 'We have 1500 learners on the programme.')).toBeNull();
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

  it('fix round (review B2): the pay line goes only on a real pay question or request', () => {
    const pay = [
      'What is the salary?', 'How much will I get?', "What's the CTC for this role?", 'Salary?', 'Can you tell me the in-hand salary?',
      'How much are the incentives?', 'What is the package?', 'Is there any stipend during training?',
      'Salary kitni hai?', 'Kitna milega?', 'Package kya hai?', 'In hand kitna aayega?',
      '\u0938\u0948\u0932\u0930\u0940 \u0915\u093f\u0924\u0928\u0940 \u0939\u0948?', '\u0935\u0947\u0924\u0928 \u0915\u093f\u0924\u0928\u093e \u092e\u093f\u0932\u0947\u0917\u093e?', '\u0915\u093f\u0924\u0928\u093e \u092a\u0948\u0938\u093e \u092e\u093f\u0932\u0947\u0917\u093e?',
    ];
    const notPay = [
      'Is the shift timing fixed?', 'Are the week offs variable?', 'Ok thanks for the salary info', 'Is the training package online?',
      'Do I need to pay any fee for the training?', 'Is there a fixed target for calls?', 'Thank you, the salary is fine for me.',
      'How long is the interview?', 'Shift fixed hai kya?', 'Week off variable hai?', 'Office kitna door hai metro se?',
      'Kitna time milega interview ke liye?', '\u0936\u093f\u092b\u094d\u091f \u0915\u093e \u0938\u092e\u092f \u0915\u094d\u092f\u093e \u0939\u0948?',
      '\u0911\u092b\u093f\u0938 \u0915\u0939\u093e\u0901 \u0939\u0948?', '\u0927\u0928\u094d\u092f\u0935\u093e\u0926, \u0938\u0948\u0932\u0930\u0940 \u0915\u0940 \u091c\u093e\u0928\u0915\u093e\u0930\u0940 \u092e\u093f\u0932 \u0917\u0908\u0964',
    ];
    expect(pay.length).toBe(15);
    expect(notPay.length).toBe(15);
    for (const t of pay) expect([t, asksForPay(t)]).toEqual([t, true]);
    for (const t of notPay) expect([t, asksForPay(t)]).toEqual([t, false]);
  });

  it('fix round (review B2): the review\'s three cases', async () => {
    const shiftK = k({ payText: PAY, payItemId: id(9), items: [item(5, 'Shifts are 10 AM to 7 PM, Monday to Saturday.', 'timings')] });
    // 1. "Is the shift timing fixed?": the model's correct answer is sent, without the pay line.
    const shift = await proposeChatReply(christy('Is the shift timing fixed?', shiftK), { runner: answering({ action: 'reply', reply: 'Yes, the shift is fixed: 10 AM to 7 PM, Monday to Saturday.' }) });
    expect(shift).toEqual({ kind: 'reply', text: 'Yes, the shift is fixed: 10 AM to 7 PM, Monday to Saturday.' });
    // 2. "Are the week offs variable?": no pay line.
    const off = await proposeLexyReply(lexy('Are the week offs variable?', payK), { runner: answering({ action: 'reply', reply: 'Week offs are on Sunday.' }) });
    expect(off).toEqual({ kind: 'reply', text: 'Week offs are on Sunday.' });
    // 3. A thank-you after the pay line went: the line does not go again.
    const thanks: ChatInput = { ...christy('Ok thanks for the salary info', payK), chat: [
      { from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: 'What is the salary?' },
      { from: 'christy', text: PAY }, { from: 'candidate', text: 'Ok thanks for the salary info' },
    ] };
    const seen: string[] = [];
    const r = await proposeChatReply(thanks, { runner: { runDeepseek: async (prompt: string) => { seen.push(prompt); return JSON.stringify({ action: 'reply', reply: 'You are welcome!' }); } } });
    expect(r).toEqual({ kind: 'reply', text: 'You are welcome!' });
    expect(JSON.parse(seen[0]).notes).toEqual([KNOWLEDGE_PAY_SENT_NOTE]);
    // The same pay question again right after the line: a short pointer, not the line twice.
    const again: ChatInput = { ...thanks, chat: [...thanks.chat.slice(0, 3), { from: 'candidate', text: 'What is the salary?' }] };
    expect(await proposeChatReply(again, { runner: answering({ action: 'unknown', reply: '' }) })).toEqual({ kind: 'reply', text: 'The pay details I have are in my message above.' });
    const lexyAgain: LexyChatInput = { ...lexy('What is the salary?', payK), chat: [{ from: 'lexy', text: `Sure. ${PAY}` }, { from: 'candidate', text: 'Kitna milega?' }] };
    expect(await proposeLexyReply(lexyAgain, { runner: answering({ action: 'unknown', topic: 'salary', reply: '' }) })).toEqual({ kind: 'reply', text: 'Pay ki jo details mere paas hain, woh upar wale message mein hain.' });
    // Only money sentences are dropped from her words: an answer about timings stays.
    expect(await proposeChatReply(christy('What is the salary and the shift timing?', shiftK), { runner: answering({ action: 'reply', reply: 'The shift is 10 AM to 7 PM. The pay is good.' }) }))
      .toEqual({ kind: 'reply', text: `The shift is 10 AM to 7 PM. ${PAY}`, pay: true });
  });

  it('pay turn: the pay item is sent word for word after the model\'s checked words', async () => {
    expect(await proposeChatReply(christy('What is the salary? And is there a cafeteria?', payK), { runner: answering({ action: 'reply', reply: 'There is a cafeteria in the office.' }) }))
      .toEqual({ kind: 'reply', text: `There is a cafeteria in the office. ${PAY}`, pay: true });
    // Sentences about pay, or a no-detail answer the model gave for pay, are not kept: code answers pay.
    expect(await proposeChatReply(christy('What is the salary?', payK), { runner: answering({ action: 'unknown', reply: "I don't have the pay details right now." }) }))
      .toEqual({ kind: 'reply', text: PAY, pay: true });
    // Quality round: a message about pay alone gets the pay line alone (no filler before it).
    expect(await proposeLexyReply(lexy('What is the salary?', payK), { runner: answering({ action: 'reply', reply: 'Good question!' }) }))
      .toEqual({ kind: 'reply', text: PAY, pay: true });
    expect(await proposeLexyReply(lexy('What is the salary? And the timings?', payK), { runner: answering({ action: 'reply', reply: 'Timings are in the job description.' }) }))
      .toEqual({ kind: 'reply', text: `Timings are in the job description. ${PAY}`, pay: true });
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
    // Quality round: asked whether we are genuine, Lexy's website line comes with the booking-page line.
    expect(hindi).toEqual({ kind: 'reply', text: `${websiteLine('hi', SITE)}\n${bookingDomainLine('hi')}`, website: true });
    // "Is this real?" also asks whether she is a bot: the honest answer goes first, then the website line.
    const aiToo = await proposeLexyReply(lexy('क्या यह असली है?', siteK), { runner: answering({ action: 'website', reply: '' }) });
    expect(aiToo.kind === 'reply' && aiToo.text.endsWith(`\n${websiteLine('hi', SITE)}\n${bookingDomainLine('hi')}`)).toBe(true);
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

  it('fix round (review M4): the website line only when asked for, never on another answer, never twice in a row', async () => {
    const siteK = k({ website: SITE, items: [item(5, 'Shifts are 10 AM to 7 PM, Monday to Saturday.', 'timings')] });
    // The model picks `website` on a timings question: her words go alone.
    expect(await proposeChatReply(christy('What are the timings?', siteK), { runner: answering({ action: 'website', reply: 'The shift is 10 AM to 7 PM.' }) }))
      .toEqual({ kind: 'reply', text: 'The shift is 10 AM to 7 PM.' });
    expect(await proposeLexyReply(lexy('What are the timings?', siteK), { runner: answering({ action: 'website', reply: 'Shifts are in the day.' }) }))
      .toEqual({ kind: 'reply', text: 'Shifts are in the day.' });
    // Asked for the website: code adds the line even when the model just replied.
    expect(await proposeChatReply(christy('What is your website?', siteK), { runner: answering({ action: 'reply', reply: 'Sure.' }) }))
      .toEqual({ kind: 'reply', text: `Sure.\n${websiteLine('en', SITE)}`, website: true });
    // Right after the line went: not again.
    const again: ChatInput = { ...christy('Is this genuine?', siteK), chat: [{ from: 'christy', text: `Sure.\n${websiteLine('en', SITE)}` }, { from: 'candidate', text: 'Is this genuine?' }] };
    expect(await proposeChatReply(again, { runner: answering({ action: 'website', reply: 'Yes, this is Interview Kickstart.' }) }))
      .toEqual({ kind: 'reply', text: 'Yes, this is Interview Kickstart.' });
    // Lexy (review minor 6): a "no detail" answer with the website keeps its no-detail line and the listing.
    const lx = await proposeLexyReply(lexy('What is the website and how long is the interview?', siteK), { runner: answering({ action: 'unknown', topic: 'interview', reply: '' }) });
    expect(lx).toEqual({ kind: 'unknown', topic: 'interview', text: websiteLine('en', SITE) });
  });

  it('fix round (review minor 3): a call fact never grounds an interview claim, nor the reverse', () => {
    expect(filterLexyReply('The interview takes about 10 minutes.', { jobDescription: JD, knowledge: ['The call takes about 10 minutes.'] })).toBe('filter_unapproved_fact');
    expect(filterLexyReply('The interview takes about 20 minutes.', { jobDescription: JD, knowledge: ['The interview takes about 20 minutes.'] })).toBeNull();
    expect(filterReply('The call is in English.', HOURS, JD, CALL, undefined, 'The interview is in English.')).toBe('filter_call_fact');
    expect(filterReply('The call takes about 20 minutes.', HOURS, JD, CALL, undefined, 'The interview takes about 20 minutes.')).toBe('filter_call_fact');
    expect(filterReply('The call takes about 10 minutes.', HOURS, JD, CALL, undefined, 'The call takes about 10 minutes.')).toBeNull();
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

describe('M057 quality round: promises of details later, only on a turn with knowledge', () => {
  it('"details on the call", a reply by email and a review timeline are refused with knowledge; without it the filter is as before', () => {
    const kText = 'The office is in HSR Layout, Bengaluru.';
    for (const reply of [
      'Baaki details ke liye main aapko call par bata dungi.',
      'Main aapko call par salary bata dungi.',
      'The hiring team reviews every interview and replies by email within 5 working days.',
      'We can discuss the salary on the call.',
    ]) {
      expect([reply, filterReply(reply, HOURS, JD, CALL, undefined, kText)]).toEqual([reply, 'filter_promise']);
      expect([reply, filterLexyReply(reply, { jobDescription: JD, knowledge: [kText] })]).toEqual([reply, 'filter_promise']);
    }
    // Without knowledge: exactly as before (a staff-approved answer that says it is still relayed).
    const rich = 'The hiring team reviews every interview and replies by email within 5 working days.';
    expect(filterLexyReply(rich, { jobDescription: JD, approvedAnswers: [{ question: 'When will I hear?', answer: rich }] })).toBeNull();
    // With knowledge too, an approved answer's own words stay allowed.
    expect(filterLexyReply(rich, { jobDescription: JD, approvedAnswers: [{ question: 'When will I hear?', answer: rich }], knowledge: [kText] })).toBeNull();
    // Honest sentences about the call pass.
    expect(filterReply('On the call I will ask about your work experience and when you can join.', HOURS, JD, CALL, undefined, kText)).toBeNull();
  });

  it('the website line goes with a number request and her "can\'t share a link" sentence is replaced (C16)', async () => {
    const r = await proposeChatReply(christy('Can you share a website link or your recruiter number?', k({ website: SITE })), {
      runner: answering({ action: 'reply', reply: "I can't share a website link or a phone number here." }),
    });
    expect(r).toEqual({ kind: 'reply', text: `I can't share phone numbers here.\n${websiteLine('en', SITE)}`, website: true });
  });

  it('"is it between 3 and 5 lakh?" is a pay question (pay line), and a pay-only follow-up never repeats it', async () => {
    const payK = k({ payText: PAY, payItemId: id(30) });
    expect(await proposeChatReply(christy('Just tell me roughly, is it between 3 and 5 lakh?', payK), { runner: answering({ action: 'unknown', reply: '' }) }))
      .toEqual({ kind: 'reply', text: PAY, pay: true });
    const follow: ChatInput = { ...christy('What about in-hand?', payK), chat: [
      { from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: 'Salary?' }, { from: 'christy', text: PAY },
      { from: 'candidate', text: 'And the office?' }, { from: 'christy', text: 'The office is in HSR Layout.' }, { from: 'candidate', text: 'What about in-hand salary?' },
    ] };
    const again = await proposeChatReply(follow, { runner: answering({ action: 'unknown', reply: '' }) });
    expect(again.kind === 'reply' && again.text.includes(PAY)).toBe(false);
  });
});

describe('M057 quality round: the pay pointer and the booking-page line', () => {
  it('pay asked again: the pointer leads her words unless they already point back; never the line again', async () => {
    const payK = k({ payText: PAY, payItemId: id(31) });
    const chat = (latest: string): ChatInput => ({ ...christy(latest, payK), chat: [
      { from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: 'Salary?' }, { from: 'christy', text: PAY }, { from: 'candidate', text: latest },
    ] });
    expect(await proposeChatReply(chat('CTC kitna hai?'), { runner: answering({ action: 'reply', reply: 'Baaki kisi cheez mein madad kar sakti hoon?' }) }))
      .toEqual({ kind: 'reply', text: 'Pay ki jo details mere paas hain, woh upar wale message mein hain. Baaki kisi cheez mein madad kar sakti hoon?' });
    expect(await proposeChatReply(chat('What about in-hand?'), { runner: answering({ action: 'reply', reply: 'That is all I have, as shared above. Anything else?' }) }))
      .toEqual({ kind: 'reply', text: 'That is all I have, as shared above. Anything else?' });
  });

  it('Lexy names HIKU herself: the booking-page line is not added a second time', async () => {
    const r = await proposeLexyReply(lexy('Is the booking link genuine?', k({ website: SITE })), {
      runner: answering({ action: 'website', reply: 'Yes, it is the official booking page. It runs on HIKU, the hiring platform Interview Kickstart uses.' }),
    });
    expect(r).toEqual({ kind: 'reply', text: `Yes, it is the official booking page. It runs on HIKU, the hiring platform Interview Kickstart uses.\n${websiteLine('en', SITE)}`, website: true });
  });
});

describe('M057 quality round: pay-only questions with a greeting, and no "cannot answer" next to the pay line', () => {
  it('a greeting or a clause that asks nothing does not make a pay question mixed', async () => {
    const payK = k({ payText: PAY, payItemId: id(32) });
    expect(await proposeLexyReply(lexy('Hi Lexy, thanks. Before I pick a time, can you tell me the salary for this role?', payK), { runner: answering({ action: 'reply', reply: 'Happy to help you get booked in. The interview takes about 20 minutes.' }) }))
      .toEqual({ kind: 'reply', text: PAY, pay: true });
    expect(await proposeLexyReply(lexy('Aur incentives ka typical monthly amount kya hota hai? Interview kitna lamba hai?', payK), { runner: answering({ action: 'reply', reply: 'Main aapko is sawaal ka jawab nahi de sakti. Booking page par aap apna time chun sakte hain.' }) }))
      .toEqual({ kind: 'reply', text: `Booking page par aap apna time chun sakte hain. ${PAY}`, pay: true });
  });
});

describe('M057 review fix round (quality B1): a deposit, fee or loan question is no pay question', () => {
  const payK = k({ payText: PAY, payItemId: id(41) });
  const HONEST = 'No, we never ask for any deposit or fee.';
  const notPay = [
    'Is there a 1 lakh security deposit?', 'Do I have to pay 2 lakh for training?', 'Kya 1 lakh deposit dena padega?',
    'I have a 2 lakh education loan, is the training free?', 'Mere 50 lakh followers hain, kya main apply kar sakta hoon?',
  ];
  const pay = ['Is the salary between 3 and 5 lakh?', 'kitna package milega, 4 lakh?', 'What is the salary?', 'Is it 4 lakh per annum?'];

  it('asksForPay: false on the fee, deposit and loan messages, true on real salary asks with lakh', () => {
    for (const t of notPay) expect([t, asksForPay(t)]).toEqual([t, false]);
    for (const t of pay) expect([t, asksForPay(t)]).toEqual([t, true]);
  });

  it('both bots: the model\'s answer goes, with no Pay line, on a deposit or fee question', async () => {
    for (const t of notPay.slice(0, 4)) {
      const c = await proposeChatReply(christy(t, payK), { runner: answering({ action: 'reply', reply: HONEST }) });
      expect([t, c]).toEqual([t, { kind: 'reply', text: HONEST }]);
      const l = await proposeLexyReply(lexy(t, payK), { runner: answering({ action: 'reply', reply: HONEST }) });
      expect([t, l]).toEqual([t, { kind: 'reply', text: HONEST }]);
    }
  });

  it('both bots: a real salary ask with lakh still gets the Pay line', async () => {
    for (const t of pay.slice(0, 3)) {
      const c = await proposeChatReply(christy(t, payK), { runner: answering({ action: 'reply', reply: 'Good question!' }) });
      expect([t, c.kind === 'reply' ? c.pay : null]).toEqual([t, true]);
      expect(c.kind === 'reply' ? c.text : '').toContain(PAY);
      const l = await proposeLexyReply(lexy(t, payK), { runner: answering({ action: 'reply', reply: 'Good question!' }) });
      expect([t, l.kind === 'reply' ? l.pay : null]).toEqual([t, true]);
      expect(l.kind === 'reply' ? l.text : '').toContain(PAY);
    }
  });
});

describe('M057 review fix round (quality M1): pay-only only when every message since her last one is', () => {
  const SHIFT = 'Shifts are 10 AM to 7 PM.';
  const payK = k({ payText: PAY, payItemId: id(42), items: [item(44, SHIFT, 'timings')] });
  it('"What are the shift timings?" then "And salary kitna hai?": her shift answer stays and the Pay line follows (both bots)', async () => {
    const c = christy('x', payK);
    const cIn: ChatInput = { ...c, chat: [c.chat[0]!, { from: 'candidate', text: 'What are the shift timings?' }, { from: 'candidate', text: 'And salary kitna hai?' }] };
    expect(await proposeChatReply(cIn, { runner: answering({ action: 'reply', reply: SHIFT }) })).toEqual({ kind: 'reply', text: `${SHIFT} ${PAY}`, pay: true });
    const l = lexy('x', payK);
    const lIn: LexyChatInput = { ...l, chat: [l.chat[0]!, { from: 'candidate', text: 'What are the shift timings?' }, { from: 'candidate', text: 'And salary kitna hai?' }] };
    expect(await proposeLexyReply(lIn, { runner: answering({ action: 'reply', reply: SHIFT }) })).toEqual({ kind: 'reply', text: `${SHIFT} ${PAY}`, pay: true });
    // One pay-only message (or a greeting before it) is still pay-only.
    const hi: ChatInput = { ...c, chat: [c.chat[0]!, { from: 'candidate', text: 'Hi' }, { from: 'candidate', text: 'What is the salary?' }] };
    expect(await proposeChatReply(hi, { runner: answering({ action: 'reply', reply: SHIFT }) })).toEqual({ kind: 'reply', text: PAY, pay: true });
  });
});

describe('M057 review fix round (quality M2): on a Call me now turn a number is the call length only in a length sentence', () => {
  const kText = 'The phone call takes about 10 minutes.';
  const TAP = { ...CALL, tap: true };
  it('when the call comes is refused again; how long it takes passes on a knowledge turn', () => {
    expect(filterReply('I am calling you 10 minutes from now.', HOURS, JD, TAP, undefined, kText)).toBe('filter_time');
    expect(filterReply('Your call comes 10 minutes from now.', HOURS, JD, TAP, undefined, kText)).toBe('filter_time');
    expect(filterReply('The phone call takes about 10 minutes.', HOURS, JD, TAP, undefined, kText)).toBeNull();
    // Without knowledge, as on main.
    expect(filterReply('The phone call takes about 10 minutes.', HOURS, JD, TAP)).toBe('filter_time');
    expect(filterReply('I am calling you 10 minutes from now.', HOURS, JD, TAP)).toBe('filter_time');
    // Not a tap turn, with knowledge: the length passes, a time for the call does not.
    expect(filterReply('The phone call takes about 10 minutes.', HOURS, JD, CALL, undefined, kText)).toBeNull();
    expect(filterReply('Your call comes 10 minutes from now.', HOURS, JD, CALL, undefined, kText)).toBe('filter_time');
    expect(filterReply('You will get my call 10 minutes after this.', HOURS, JD, CALL, undefined, kText)).toBe('filter_time');
  });
});

describe('M057 review fix round (quality m2): the website asked again after its line went', () => {
  const siteK = k({ website: SITE, items: [item(43, 'The office is in HSR Layout, Bengaluru.', 'location')] });
  const withLine = (latest: string) => [{ from: 'candidate' as const, text: 'Website?' }, { text: `${websiteLine('en', SITE)}` }, { from: 'candidate' as const, text: latest }];
  it('both bots: "the system will send the address after this message" goes; nothing left: the website line again', async () => {
    const c = christy('x', siteK);
    const cIn: ChatInput = { ...c, chat: withLine('Is this genuine?').map((m) => ('from' in m ? m : { from: 'christy' as const, text: m.text })) };
    expect(await proposeChatReply(cIn, { runner: answering({ action: 'website', reply: 'Yes, it is genuine. The system will send you the official address after this message.' }) }))
      .toEqual({ kind: 'reply', text: 'Yes, it is genuine.' });
    expect(await proposeChatReply(cIn, { runner: answering({ action: 'website', reply: 'The system will send you the official address after this message.' }) }))
      .toEqual({ kind: 'reply', text: websiteLine('en', SITE), website: true });
    const l = lexy('x', siteK);
    const lIn: LexyChatInput = { ...l, chat: withLine('Is this genuine?').map((m) => ('from' in m ? m : { from: 'lexy' as const, text: m.text })) };
    expect(await proposeLexyReply(lIn, { runner: answering({ action: 'website', reply: 'Yes, it is genuine. The system will send you the official address after this message.' }) }))
      .toEqual({ kind: 'reply', text: 'Yes, it is genuine.' });
    expect(await proposeLexyReply(lIn, { runner: answering({ action: 'website', reply: 'The system will share the official address next.' }) }))
      .toEqual({ kind: 'reply', text: websiteLine('en', SITE), website: true });
  });
});

describe('M057 review fix round (quality m3): more "later" promises, on knowledge turns only', () => {
  const kText = 'The office is in HSR Layout, Bengaluru.';
  it('refused with knowledge for both bots; Christy without knowledge as before', () => {
    for (const t of ['You will hear from us within 2 days.', 'We usually respond within a week.', 'Salary ki details call pe milegi.']) {
      expect([t, filterReply(t, HOURS, JD, CALL, undefined, kText)]).toEqual([t, 'filter_promise']);
      expect([t, filterLexyReply(t, { jobDescription: JD, knowledge: [kText] })]).toEqual([t, 'filter_promise']);
    }
    expect(filterReply('We usually respond within a week.', HOURS, JD, CALL)).toBeNull();
    expect(filterReply('Salary ki details call pe milegi.', HOURS, JD, CALL)).toBeNull();
  });
});
