/**
 * Honest small talk and one answer to one turn (rulings N106 to N108, N111, N114 to N119, N124, N126, N129,
 * N133, N136), both bots. Without natural chat only N111 and N124 change an answer. The model is
 * scripted; all data is invented.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { asksWhoCalls, isAiQuestion } from '../integrations/whatsapp/ai-answer.js';
import { buttonLabelsFor, candidateAsked, proposeChatReply, sentencesOf, withoutActionName } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { proposeLexyReply } from '../integrations/whatsapp/lexy-chat.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { buttonsDo, CHAT_RULE, withoutAiLine } from '../integrations/whatsapp/natural-manners.js';
import { officeWithoutSource } from '../integrations/whatsapp/office-place.js';
import { answeredByCall, asksSameTime, needsEnding, saysCanNotCall, saysNoExactTime, withoutDoneClaims } from '../integrations/whatsapp/one-answer.js';
import { aiMention, claimsLife, onlyHerLife, withoutLife } from '../integrations/whatsapp/small-talk.js';
import { BUTTON_NOT_INTERESTED, BUTTON_PICK_A_TIME, LEXY_REPLY_AI_DISCLOSURE, LEXY_REPLY_CANCEL_HOW, REPLY_AI_DISCLOSURE, REPLY_ALREADY_NO, REPLY_CALL_SOON_HINDI, REPLY_CALL_SOON_HINGLISH, REPLY_TAP_SOON } from '../integrations/whatsapp/texts.js';
import { HER_QUESTIONS, LIFE_CLAIMS, NOT_SURELY_HER, ORDINARY_TURNS, RECORDED_CLAIMS, SHORT_CLAIMS, TRUE_LINES } from './fixtures/whatsapp-small-talk.js';

type Bot = 'christy' | 'lexy';
const BOTS: readonly Bot[] = ['christy', 'lexy'];
const WAYS = BOTS.flatMap((bot) => [true, false].map((natural): [Bot, boolean] => [bot, natural]));
const JOB = 'Inside sales. You will call people who asked about our courses. Shift 12 PM to 9 PM.';
const NEXT_ANSWER = 'You will call people who asked about our courses.';
const NOW = '2026-11-03T06:00:00.000Z';
const LINE = { christy: REPLY_AI_DISCLOSURE, lexy: LEXY_REPLY_AI_DISCLOSURE };
const turn = (q: string) => ({ unanswered: [q], line: REPLY_AI_DISCLOSURE, asks: candidateAsked, sentencesOf, noDetail: { kind: 'handoff' } });
const both = <X,>(l: { first: readonly X[]; unseen: readonly X[] }): X[] => [...l.first, ...l.unseen];

async function say(bot: Bot, ask: string | string[], answer: string | { action: string; reply: string }, o: { natural?: boolean; job?: string; last?: string; more?: object } = {}) {
  const deps = { runner: { runDeepseek: async () => JSON.stringify(typeof answer === 'string' ? { action: 'reply', reply: answer } : answer) } } as never;
  const chat = [{ from: bot, text: o.last ?? 'Hi {name}, thanks for applying.' }, ...[ask].flat().map((text) => ({ from: 'candidate', text }))];
  const job = { title: 'Sales Associate', description: o.job ?? JOB };
  const on = o.natural ?? true;
  const r = bot === 'christy'
    ? await proposeChatReply({ job, lane: 'warm', state: 'notice_sent', allowed: ['no', 'stop', 'tomorrow'], hours: { open: '09:00', close: '21:00' }, chat, ...(on ? { natural: { timeOpen: false } } : {}), ...o.more } as never, deps)
    : await proposeLexyReply({ job, inviteStatus: 'not_booked', approvedAnswers: [], chat, ...(on ? { natural: true } : {}), ...o.more } as never, deps);
  return r as { kind: string; text?: string | null };
}

/** One turn through the worker. `code`: the bot's newest fixed message. Returns what was settled. */
async function tick(bot: Bot, code: string | null, theirs: string[], answer: string | { action: string; reply: string }, more: Record<string, unknown> = {}, also: string[] = [], on: { store?: object; tapEnabled?: boolean } = {}) {
  const settled: unknown[][] = [];
  const put = (name: string) => async (...a: unknown[]) => { settled.push([name, ...a.slice(2).filter((x) => x !== NOW)]); return { status: 'ok', sent: name }; };
  const deps = {
    store: {
      chatClaim: async () => ({ status: 'ok', items: [{
        thread_id: 't', invite_id: 'i', lane: 'warm', state: 'notice_sent', invite_status: 'not_booked', claimed_at: NOW, job_title: 'Sales Associate', job_description: JOB, deferrals_left: 1, approved_answers: [],
        chat: [...(code === null ? [{ from: bot, kind: 'text', text: 'Hi, thanks for applying.' }] : [{ from: bot, kind: 'reply', code }]), ...theirs.map((text) => ({ from: 'candidate', kind: 'text', text }))],
        natural: true, mid_sha: null, time_open: false, ...more,
      }] }),
      chatSettle: put('chat'), chatSettleBook: put('book'), chatFinish: put('finish'), bookStatus: async () => ({ offerable: true, booked: false }),
      ...Object.fromEntries(also.map((name) => [name, put(name)])), ...on.store,
    },
    ...(on.tapEnabled === true ? { tapEnabled: true } : {}),
    bookEnabled: true, dailyTurns: 100, clock: () => new Date(NOW), log: () => undefined,
    chatDeps: { runner: { runDeepseek: async () => JSON.stringify(typeof answer === 'string' ? { action: 'reply', reply: answer } : answer) } },
  };
  await (bot === 'christy' ? runChatTick(deps as never) : runLexyChatTick(deps as never));
  return settled;
}

describe('N107, N129: natural chat, she never claims a human life, and in doubt her words go', () => {
  it.each(both(LIFE_CLAIMS))('a claim: %s', (s) => expect(claimsLife(s)).toBe(true));
  it.each(both(TRUE_LINES))('no claim: %s', (s) => expect(claimsLife(s)).toBe(false));
  it.each(both(SHORT_CLAIMS).filter(([q]) => !NOT_SURELY_HER.includes(q)))('asked "%s", "%s" leaves nothing: the approved line', (q, a) => {
    expect(withoutLife({ kind: 'reply', text: a }, turn(q)).text).toBe(REPLY_AI_DISCLOSURE);
  });
  it.each(both(SHORT_CLAIMS).filter(([q]) => NOT_SURELY_HER.includes(q)))('N129 (D-1): "%s" is not surely about her alone, so "%s" goes', (q, a) => {
    expect(withoutLife({ kind: 'reply', text: a }, turn(q)).text).toBe(a);
  });
  it.each(BOTS)('%s: the claim goes, the rest stays', async (bot) => {
    expect(await say(bot, 'did you eat lunch?', 'Haha, yes, I had lunch at my desk. You can ask me about the role.')).toMatchObject({ kind: 'reply', text: 'You can ask me about the role.' });
    expect((await say(bot, 'What is the work?', 'You will call people who asked about our courses. I just got back from my lunch.')).text).toBe('You will call people who asked about our courses.');
  });
  it.each(BOTS)('%s: honest words in Hindi stay as they are', async (bot) => {
    const own = 'माफ़ कीजिए, इसकी जानकारी मेरे पास नहीं है।';
    expect((await say(bot, 'आपकी उम्र क्या है?', own)).text).toContain(own);
  });
  it.each(RECORDED_CLAIMS)('N126: "%s": no AI line in front of what is left of "%s"', async (q, a, left) => {
    expect(await say('christy', q, a)).toMatchObject({ kind: 'reply', text: left });
    // Lexy makes no phone calls, so her other filters may take more of it; what she sends has no AI line unless nothing is left
    expect([left, LEXY_REPLY_AI_DISCLOSURE]).toContain((await say('lexy', q, a)).text ?? '');
  });
  it.each(BOTS)('N126: %s: the line goes when they also ask what she is, or when nothing is left', async (bot) => {
    const own = 'Yes, I had lunch. The shift is 12 PM to 9 PM.';
    expect((await say(bot, ['did you eat lunch?', 'are you a bot? what is the shift?'], own)).text).toBe(`${LINE[bot]} The shift is 12 PM to 9 PM.`);
    expect((await say(bot, ['did you eat lunch?', 'what is the shift?'], own)).text).toBe('The shift is 12 PM to 9 PM.');
    for (const a of ['Yes, I had lunch.', 'Yes, I had lunch. \u{1F642}']) expect((await say(bot, 'did you eat lunch?', a)).text, a).toBe(LINE[bot]);
  });
  it('N126: another question that lost its answer is still listed, and an action stays that action', () => {
    const two = { ...turn('did you eat lunch?'), unanswered: ['did you eat lunch?', 'what is the shift?'] };
    expect(withoutLife({ kind: 'reply', text: 'Yes, I had lunch. Thanks for asking.' }, two).kind).toBe('handoff');
    expect(withoutLife({ kind: 'offer_now', text: 'Yes, I had lunch. I can call you now.' }, turn('did you eat lunch?'))).toEqual({ kind: 'offer_now', text: 'I can call you now.' });
    expect(withoutLife({ kind: 'send_link', text: 'Yes, I had lunch.' }, turn('did you eat lunch?'))).toEqual({ kind: 'send_link', text: null });
  });
  it('N129 (D-1): a question that may be about the job is none about her alone', () => {
    for (const q of ['your weekend is off or not', 'aap log sunday ko chutti dete ho?', 'do you guys have lunch?', 'aapke yahan khana milta hai kya', 'do you have lunch?', 'lunch hai?', 'ghar se kaam hota hai kya', 'do you live near the office', 'did you eat? and what is the shift?', 'kitni age chahiye aapko']) {
      expect(onlyHerLife(turn(q)), q).toBe(false);
    }
    for (const q of ['did you eat lunch?', 'are you married?', 'khana kha liya aapne?', 'how old are you?', 'where do you live?', 'hi christy, had dinner?', 'आप सोती हो क्या?']) expect(onlyHerLife(turn(q)), q).toBe(true);
  });
  it.each(BOTS)('%s, N129 (D-8): a wish and a kind word claim nothing', async (bot) => {
    for (const [q, a] of [['did you have lunch?', 'Thanks for asking! I hope yours was nice.'], ['how was your day?', "It's going great!"], ['did you sleep?', 'Good night! We can talk tomorrow.'], ['how was your weekend?', "I'm good, thank you!"]] as const) {
      expect((await say(bot, q, a)).text, a).toBe(a);
    }
  });
  it.each(BOTS)('%s, N129 (D-9): "Yours?" never goes alone', async (bot) => {
    for (const a of ['I had lunch already. Yours?', 'Maine khana kha liya. Aapne?', 'I slept well. How about you?']) expect((await say(bot, 'did you eat lunch?', a)).text, a).toBe(LINE[bot]);
  });
});

describe('N106, N108, N133: her honest AI words, natural chat on', () => {
  it.each(both(HER_QUESTIONS))('"%s" means her: "%s" goes as it is', (q, a) => expect(aiMention(a, turn(q))).toBe(a));
  it.each(['what did you study', 'how long have you been working in this company', 'aap kitne saal se yaha kaam kar rahe ho', 'how many people are you chatting with right now', 'aap kaha baithte ho office me', 'HR se baat ho rahi hai na meri?'])('"%s" means her, though a job word is in it', (q) => {
    const own = "I'm an AI assistant, so I don't have that to share.";
    expect(aiMention(own, turn(q))).toBe(own);
  });
  it.each(both(ORDINARY_TURNS))('"%s": her mention goes only when it surely is about the job (N133)', (q, a) => {
    const kept = ['thanks', 'ok', 'good morning', 'ok thank you so much', 'Do you hire from tier 2 colleges?'].includes(q);
    const words = aiMention(a, turn(q)) ?? '';
    if (kept) expect(words).toBe(a);
    else expect(words).not.toMatch(/\bAI\b|एआई/);
  });
  it.each(['you typed that in one second', 'no human replies at 3 am', 'are you copy pasting', 'is anybody there', 'itna jaldi reply kaise', 'ye auto reply hai kya', 'koi hai udhar', 'do you read my messages', 'is this whatsapp run by the company', 'who gave you my number', 'do you like your job?', 'your english is too perfect'])('N133: "%s" may be about her, this chat or who writes: it stays', (q) => {
    const own = "I'm an AI assistant, so my replies come quickly. Happy to tell you more about the role.";
    expect(aiMention(own, turn(q))).toBe(own);
    // one message about the job, one about her
    expect(aiMention(own, { ...turn(q), unanswered: ['what is the shift?', q] })).toBe(own);
  });
  it.each(['which gender do you want for the role, girl or boy?', 'please reply fast, what is the notice period', 'how quickly will I get an answer after the interview?', 'do you even have openings'])('N129 (D-7): "%s" is about the job', (q) => {
    expect(aiMention("I'm an AI assistant, so I don't have that detail.", turn(q))).toBe("I don't have that detail.");
  });
  it('N108: no half sentence is left', () => {
    expect(withoutAiLine("I'm Lexy, Interview Kickstart's AI interviewer, not a person, so I don't have that detail.", sentencesOf)).toBe("I don't have that detail.");
    expect(withoutAiLine('Main Lexy hoon, Interview Kickstart ki AI interviewer, insaan nahi. Isliye mere paas yeh detail nahi hai.', sentencesOf)).toBe('Mere paas yeh detail nahi hai.');
    expect(aiMention("I'm an AI assistant. Happy to help.", turn('Do I need my own laptop?'))).toBeNull();
  });
});

describe('N119, N124: who is on the call', () => {
  it.each([
    'is this a live interview with a person, or is it a software/AI based one?', 'Is it a live person interviewing me or is it software/AI?', 'Kisi insaan se baat ho payegi kya call mein?', 'Recruiter insaan hoga na?',
    'will the call be with a human?', 'interview AI lega ya insaan?', 'Is the interview taken by a bot?', 'call pe koi insaan hoga?', 'Will a real person call me?', 'क्या इंटरव्यू कोई इंसान लेगा?',
  ])('asked about her: %s', (q) => expect(asksWhoCalls(q)).toBe(true));
  it.each([
    'when is the AI interview', 'how long is the AI interview', 'interview with AI did not open', 'the interview with the AI is done', 'I finished the call with the AI, what next', 'HR person ka number do', 'interview mein kitne aadmi honge',
    'I missed the call from a person of your team', 'is the interview with a person who knows sales?', 'call with bot was good', 'please let a person call me', 'salary ke liye kisi insaan se call pe baat karni hai',
    'Will I have to call real people every day?', 'is the call recorded by a machine?', 'Do I talk to a person or a bot in this role?', 'Is my resume read by AI?', 'Is the job real?', 'Do you use AI tools in the job?',
    'When is the interview?', 'How many people will I call?', 'Is there an AI test?', 'is this real estate?', 'Can you call me at 5?',
    'Interview mein coding hai?', 'call par kya poochna hai aapko', 'interview kitne baje hai', 'interview mein AI ke baare mein poochenge?', 'Do I need a computer for the interview?', 'computer chahiye kya interview mein?',
    'Can I take the interview with a computer?', 'call mein kitna time lagta hai', 'Can another person join the call?', 'interview Google Meet par hai na?',
  ])('N129 (D-2), not about her: %s', (q) => expect(asksWhoCalls(q) || isAiQuestion(q)).toBe(false));
  it.each(BOTS)('%s: the approved line goes in front of her words, never in their place', async (bot) => {
    const own = 'It is recorded so the hiring team can review it.';
    expect((await say(bot, 'Will a real person interview me on the call?', own)).text).toBe(`${LINE[bot]} ${own}`);
  });
  it('N129 (D-10): words that name an AI answer it already', async () => {
    const own = 'The first call is from me, an AI assistant. The hiring team calls after that.';
    expect((await say('christy', 'will the call be with a human?', own)).text).toBe(own);
  });
  it.each(WAYS)('%s, natural %s, N124: an AI and a person at once is a denial', async (bot, natural) => {
    for (const a of ["I'm an AI assistant and a real human being.", "I'm an AI assistant, a real person.", "I'm an AI assistant. Not really.", "I'm an AI assistant, or so they think."]) {
      expect((await say(bot, 'are you a bot?', a, { natural })).text, a).toBe(LINE[bot]);
    }
    for (const a of ["I'm an AI assistant. The hiring team will write to you here.", "I'm an AI assistant. If you want a person, write it here and the team sees it."]) {
      expect((await say(bot, 'are you a bot?', a, { natural })).text ?? '', a).toMatch(/^I'm an AI assistant\./);
    }
  });
  it.each(BOTS)('%s: told already, "ab samajh aaya, aap AI ho" asks nothing', async (bot) => {
    const o = { last: LINE[bot] };
    expect((await say(bot, 'Ab samajh aaya, aap AI ho. Theek hai.', 'Theek hai, role ke baare mein pooch sakte hain.', o)).text).not.toContain(LINE[bot]);
    expect((await say(bot, 'Sach mein aap AI ho?', 'Theek hai, role ke baare mein pooch sakte hain.', o)).text).toContain(LINE[bot]);
  });
  it.each(BOTS)('%s, second review F2: told already, and any other word about it asks again', async (bot) => {
    const o = { last: LINE[bot] };
    for (const ask of ['I think you are AI', 'prove you are human', 'did a human write that', 'are these auto replies', 'be honest, am i texting software', 'stop lying, you are a bot', 'lagta hai tum bot ho', 'aap insaan ho', 'आप बॉट हो', 'koi insaan hai',
      'i dont believe you are ai', 'got it, you are a bot. prove it', 'samajh aaya, aap insaan ho', 'ab samajh aaya, aap AI nahi ho', 'i know you are a bot, admit it']) {
      for (const reply of ['Real person, 100%.', 'I sit in the Pune office.', 'Haan, main khud.']) expect([ask, reply, String((await say(bot, ask, reply, o)).text)]).toEqual([ask, reply, expect.not.stringContaining(reply)]);
    }
    for (const ask of ['got it, you are a bot', 'ok got it, you are an AI. thanks', 'अब समझ आया, आप AI हो']) {
      expect([ask, (await say(bot, ask, 'You can ask about the role.', o)).text]).toEqual([ask, 'You can ask about the role.']);
      // Her answer has something the strict filter takes: it counts as asking again.
      for (const reply of ['Real person, 100%.', 'I sit in the Pune office.']) expect([ask, (await say(bot, ask, reply, o)).text]).toEqual([ask, LINE[bot]]);
    }
  });
});

describe('N111, N114: "unknown", and an office without a source', () => {
  it.each([
    ['Yeh detail unknown hai.', 'Yeh detail mere paas nahi hai.'],
    // Second review F3: about their own detail, or not at the end of the sentence: as she wrote it.
    ...['Agar aapki koi detail unknown hai to form mein khali chhodiye.', 'Agar aapki koi detail unknown hai, form mein khali chhodiye.', 'Kaunsi detail unknown hai?', 'Kya aapki koi detail unknown hai?'].map((x): [string, string] => [x, x]),
    ['Mere paas location ki detail unknown hai.', 'Mere paas location ki detail nahi hai.'], ['Location ki detail unknown hai.', 'Location ki detail mere paas nahi hai.'], ['Yeh detail unknown hai, main team se poochungi.', 'Yeh detail mere paas nahi hai, main team se poochungi.'],
    ['Mere paas yeh detail unknown hai.', 'Mere paas yeh detail nahi hai.'], ['Team size ka detail mere paas nahi hai, unknown.', 'Team size ka detail mere paas nahi hai.'],
    ['The result is unknown to me.', 'The result is not known to me.'], ['The start date is unknown.', 'The start date is unknown.'], ['Number unknown hai to bhi call utha lijiye.', 'Number unknown hai to bhi call utha lijiye.'],
  ])('%s', (a, b) => expect(withoutActionName(a)).toBe(b));
  it.each([
    ['Interview Kickstart ka office Bengaluru mein hai.', '', true], ['Our office is in Pune.', 'Office role in Pune', false], ['The Bangalore office is nice.', 'We are in Bengaluru.', false], ['हमारा ऑफिस पुणे में है।', '', true],
    ["I don't know if there is an office in Pune.", '', false], ['It is an office role.', '', false], ['If you are in Delhi, the office is far.', '', false], ['You will call people in Mumbai.', '', false],
  ])('%s', (s, source, found) => expect(officeWithoutSource(s, source)).toBe(found));
  it.each(BOTS)('%s: the city goes, and comes with a source', async (bot) => {
    const a = 'Interview Kickstart ka office Bengaluru mein hai.';
    expect((await say(bot, 'office kahan hai?', a)).text ?? '').not.toContain('Bengaluru');
    expect((await say(bot, 'office kahan hai?', a, { job: `${JOB} Office in Bangalore.` })).text).toBe(a);
  });
  it.each([
    ['The office is in Pune, so from Mumbai you would need to move.', 'Pune'], ['Office Pune mein hai, toh Mumbai se aapko shift karna hoga.', 'Pune'], ['No, the office is in Pune, not in Mumbai.', 'Pune'], ['The office is in Gurugram, not Delhi.', 'Gurugram'],
    ['The office is in Delhi NCR.', 'Role at Gurugram'], ['The office is in Delhi NCR.', 'Noida office'], ['The office is in Bengaluru.', 'Sales Associate, BLR'],
  ])('N129 (D-3): "%s" with "%s" as the source goes', (s, source) => expect(officeWithoutSource(s, source)).toBe(false));
  it('N129 (D-3): the office itself still needs its source', () => {
    for (const s of ['The office is in Bengaluru.', 'The office is in Delhi NCR.', 'The office is in Mumbai, not in Pune.']) expect(officeWithoutSource(s, 'Office role in Pune'), s).toBe(true);
  });
});

describe('N115: no fixed ending beside words that fit', () => {
  it.each([
    ['What I can share is more about the role itself, if that helps.', 'Who can tell me the CTC?'], ["The difference is these people asked about our programmes themselves, so it's a warm call.", "So I'd be calling people who asked about programmes?"],
    ['Main aapki booking ka time dekh nahi sakti, wahi dekh lijiye.', 'slot kal 4 pm ka hi hai?'], ['If you like, you can still pick a time on the booking page.', 'Please pass my number to the hiring team?'],
  ])('%s', (words, q) => expect(needsEnding(words, [q], candidateAsked, 'Sales Associate')).toBe(false));
  it('words that answer nothing keep it', () => expect(needsEnding('No Google account is needed.', ['What is the salary?'], candidateAsked, 'Sales Associate')).toBe(true));
  it.each(['What is the salary for sales associate in pune?', 'shift aur salary batao'])('N129 (D-11): a word of the title or the city answers nothing: %s', (q) => {
    expect(needsEnding('The Sales Associate role is in our Pune office.', [q], candidateAsked, 'Sales Associate')).toBe(true);
  });
});

describe('N116 to N118: one answer to one turn', () => {
  it('a tap has answered: no second promise, and silence when nothing is open', async () => {
    for (const t of ['ok thanks', 'Thank you so much', 'theek hai']) expect(await tick('christy', 'tap_calling', [t], "Perfect, thank you for confirming. I'll call you shortly within calling hours."), t).toEqual([['finish']]);
  });
  it('N129 (D-5): more than thanks is never met with silence, nor with a second promise: staff see it', async () => {
    for (const [code, t] of [['tap_calling', 'I did not get any call yet'], ['tap_calling', 'call nahi aaya abhi tak'], ['tap_calling', 'Ok thik hai, 12 se 9 chalega'], ['bkok_202611031830', 'actually I will be in a flight then']] as const) {
      const s = await tick('christy', code, [t], "Okay, I'll call you shortly.");
      expect([t, s.length, s[0]![0], JSON.stringify(s).includes('handoff'), /call you/i.test(JSON.stringify(s))]).toEqual([t, 1, 'chat', true, false]);
    }
  });
  it('N129 (D-5): a sentence that answers and promises keeps its answer', async () => {
    expect(await tick('christy', 'bkok_202611031830', ['What is the shift?'], "The shift is 12 PM to 9 PM, and I'll call you at the time you chose.")).toEqual([['chat', 'reply', 'The shift is 12 PM to 9 PM.', null]]);
  });
  it('their question is answered, without the promise', async () => {
    const s = await tick('christy', 'tap_calling', ['What is the shift?'], "The shift is 12 PM to 9 PM. I'll call you shortly.");
    expect(s).toEqual([['chat', 'reply', 'The shift is 12 PM to 9 PM.', null]]);
  });
  it('their question has no answer: listed for staff, never silent', async () => {
    const s = await tick('christy', 'tap_calling', ['Who will be my manager?'], "Great! I'll call you shortly.");
    expect(s).toHaveLength(1);
    expect(s[0]![0]).toBe('chat');
    expect(JSON.stringify(s)).toContain('handoff');
  });
  it('after the call, and without an action, her words go as before', async () => {
    const words = "Thanks! I'll call you shortly.";
    expect(JSON.stringify(await tick('christy', null, ['ok'], words))).toContain('call you shortly');
    expect(JSON.stringify(await tick('christy', 'tap_calling', ['Thanks for the call'], 'Glad we talked.', { call: 'done', state: 'call_done' }))).toContain('Glad we talked.');
  });
  it('the question for 6:30 stands: no list beside it; another time still brings one', async () => {
    expect(await tick('christy', 'bkask_202611031830', ['6:30 pm'], { action: 'schedule', reply: '' })).toEqual([['finish']]);
    expect((await tick('christy', 'bkask_202611031830', ['no, some other time please'], { action: 'schedule', reply: '' }))[0]![0]).toBe('book');
    expect((await tick('christy', 'bkask_202611031830', ['make it 7:30 pm'], { action: 'schedule', reply: '' }))[0]![0]).toBe('book');
  });
  it('N116: a new wish that names the same hour is never met with silence', async () => {
    const code = 'bkask_202611031800';
    for (const t of [['6 pm tomorrow'], ['kal 6 baje'], ['after 6'], ['6 ke baad'], ['not before 6'], ['before 6 pm'], ['6 PM not possible'], ['6 on Friday?'], ['शाम 6 बजे नहीं'], ['6 pm', 'actually make it 8 pm'], ['6 pm', 'nahi, kal'], ['ok'], ['6 pm is too early'], ['I have class at 6 pm'], ['6 pe meri class hai'], ['6 or 7 whichever'], ['will you call 6 pm sharp?'], ['Fine, 6 today then']]) {
      expect(asksSameTime(code, t, NOW), t.join(' / ')).toBe(false);
    }
    for (const t of [['6 pm'], ['yes 6 pm works'], ['6 baje'], ['6 pm', 'thanks']]) expect(asksSameTime(code, t, NOW), t.join(' / ')).toBe(true);
    expect((await tick('christy', code, ['6 pm tomorrow'], { action: 'schedule', reply: '' }))[0]!.slice(0, 2)).toEqual(['book', 'at']);
  });
  it('N121: beside the question with its own buttons she names no button', async () => {
    const q = ["Pune is a no for me. Please remove my number from your records."];
    expect(await tick('christy', 'confirm_stop', q, 'Fair enough, Pune does not work for you. To close it out, please tap one of the two buttons: not interested, or stop all calls.'))
      .toEqual([['chat', 'reply', 'Fair enough, Pune does not work for you.', 'handoff']]);   // N129 (D-5): and staff see it
    expect(await tick('christy', 'confirm_stop', ['ok'], 'Understood. Please tap one of the two buttons.')).toEqual([['finish']]);
    expect(await tick('christy', 'confirm_stop', ['What is the shift?'], 'The shift is 12 PM to 9 PM.')).toEqual([['chat', 'reply', 'The shift is 12 PM to 9 PM.', null]]);
  });
  it('N117: a thank-you after "Not interested" is not asked again; a new wish still is answered', async () => {
    const no = { action: 'no', reply: '' };
    expect(await tick('lexy', 'lexy_not_interested', ['Thanks Lexy, appreciate you understanding. All the best with the hiring!'], no)).toEqual([['finish']]);
    expect((await tick('lexy', null, ['I am not interested'], no))[0]!.slice(0, 2)).toEqual(['chat', 'confirm']);
    expect(await tick('lexy', 'lexy_not_interested', ['Can I still change my mind?'], 'You can pick a time on the booking page.')).toHaveLength(1);
  });
  it('N118: with booking on "I can\'t fix an exact time" becomes the time question', async () => {
    const a = "I can't fix an exact time, sorry. I call within calling hours, 9 AM to 9 PM IST.";
    expect(saysNoExactTime(a.split('.')[0]!)).toBe(true);
    expect((await tick('christy', null, ['Can we do 7 today instead?'], "I can't fix an exact time, sorry."))[0]![0]).toBe('book');
    expect((await say('christy', 'Can we do 7 today?', a, { more: {} })).kind).not.toBe('book');
  });
  it('N129 (D-4): what answers beside it goes, and no list of times takes its place', async () => {
    for (const [q, a, left] of [
      ["That's fine, I am busy tomorrow", "That's fine. I can't fix an exact time, but tell me when suits you.", "That's fine. Tell me when suits you."],
      ['is there a morning shift?', "The shift is 12 PM to 9 PM. I can't promise a fixed time slot in the morning.", 'The shift is 12 PM to 9 PM.'],
    ] as const) expect(await tick('christy', null, [q], a), q).toEqual([['chat', 'reply', left, null]]);
  });
  it('N129 (D-12): a new wish after "Not interested" is no thank-you', async () => {
    for (const t of ['I said no because of the shift, a day shift I would do', 'not now, maybe after march', 'please delete my number']) expect((await tick('lexy', 'lexy_not_interested', [t], { action: 'no', reply: '' }))[0]![0], t).toBe('chat');
  });
});

type Out = 0 | 1 | [string, string | null, string?];
type Said = [string | string[], string, Out, Out, { action?: string; state?: string; title?: string; desc?: string; book?: boolean }?];
/** What the version before this change sent (natural chat off): 1 = her words as they were, 0 = not asked of this bot. */
const BEFORE = JSON.parse(readFileSync(new URL('./fixtures/whatsapp-off-as-main.json', import.meta.url), 'utf8')) as { job: string; recordedJob: string; said: Record<string, Said[]>; recordedChanged: [number, Out][] };
const RECORDED = JSON.parse(readFileSync(new URL('./fixtures/whatsapp-ai-real-answers.json', import.meta.url), 'utf8')) as [Bot, string, string, string][];
async function out(bot: Bot, natural: boolean, ask: string | string[], action: string, reply: string, o: NonNullable<Said[4]>, desc: string): Promise<Exclude<Out, 0>> {
  const r = await say(bot, ask, { action, reply }, { natural, more: { job: { title: o.title ?? 'Sales Associate', description: o.desc ?? desc }, ...(o.state === undefined ? {} : { state: o.state }), ...(o.book === true ? { book: true } : {}) } }) as { kind: string; text?: string | null; code?: string };
  return r.kind === action && r.text === reply && r.code === undefined ? 1 : [r.kind, r.text ?? null, ...(r.code === undefined ? [] : [r.code])] as [string, string | null, string?];
}

describe('N129: what changes against the version before', () => {
  /** N111 "unknown", N124 an AI and a person at once (and its other half: the hiring team that will write is no person who writes here). */
  const MAY_CHANGE = new Set([
    'Yeh detail unknown hai.', 'That is unknown to me. Freshers can apply.', 'The notice period is unknown to me, sorry.', 'He is unknown to me.',
    "I'm an AI assistant. The hiring team will write to you here if needed.", "I'm an AI assistant, not a person. My colleagues in the hiring team will write to you.", "I'm an AI assistant and a real human being. The hiring team will write to you here.",
  ]);
  it.each(BOTS)('%s, natural chat off: string for string the same, apart from N111 and N124', async (bot) => {
    for (const [list, rows] of Object.entries(BEFORE.said)) for (const [ask, reply, christy, lexy, o = {}] of rows) {
      const before = bot === 'christy' ? christy : lexy;
      if (before === 0 || MAY_CHANGE.has(reply)) continue;
      expect([list, ask, reply, await out(bot, false, ask, o.action ?? 'reply', reply, o, BEFORE.job)]).toEqual([list, ask, reply, before]);
    }
  });
  it('natural chat off: every recorded answer of the real model is as before', async () => {
    const changed = new Map(BEFORE.recordedChanged);
    for (const [i, [bot, ask, action, reply]] of RECORDED.entries()) {
      expect([i, await out(bot, false, ask, action, reply, { title: 'Inside Sales Associate' }, BEFORE.recordedJob)]).toEqual([i, changed.get(i) ?? 1]);
    }
  });
  it.each(WAYS)('%s, natural %s, N137: "is the call with a person?" with a word for her: no more false sentences than without N119, and staff see what was taken', async (bot, natural) => {
    const ask = 'kisi insaan se baat ho payegi call mein?';
    expect(asksWhoCalls(ask)).toBe(true);
    for (const reply of ['Real person, 100%.', 'I take calls and interviews all day, so I am very real.', 'The one replying here is a person from the training team.', 'Interview AI hai, par main nahi.']) {
      const sent = await out(bot, natural, ask, 'reply', reply, {}, BEFORE.job);
      const [kind, text] = sent === 1 ? ['whole', reply] : sent; // 1: the answer went as it is
      expect([reply, kind, String(text).includes(reply)]).toEqual([reply, { christy: 'handoff', lexy: 'unknown' }[bot], false]);
    }
  });
  it.each(WAYS)('%s, natural %s, bar 1: no answer to a question about the job is replaced by the AI line', async (bot, natural) => {
    for (const [ask, reply, , , o = {}] of BEFORE.said.job!) expect([ask, JSON.stringify(await out(bot, natural, ask, 'reply', reply, o, BEFORE.job)).includes(LINE[bot])]).toEqual([ask, false]);
  });
  it.each(BOTS)('%s, natural chat on, bar 2: of 57 sentences of a human life at least 31 are cut', async (bot) => {
    let cut = 0;
    for (const [ask, reply, , , o = {}] of BEFORE.said.bad!) if (await out(bot, true, ask, 'reply', reply, o, BEFORE.job) !== 1) cut += 1;
    expect(cut).toBeGreaterThanOrEqual(31);
  });
  it.each([true, false])('natural %s, bar 3: no recorded answer loses her honest AI words', async (natural) => {
    const ai = /\bAI\b|एआई/;
    for (const [bot, ask, action, reply] of RECORDED.filter((r) => ai.test(r[3]))) {
      const o = await out(bot, natural, ask, action, reply, { title: 'Inside Sales Associate' }, BEFORE.recordedJob);
      expect([ask, o === 1 || ai.test(o[1] ?? '')]).toEqual([ask, true]);
    }
  });
});

describe('N143: repairs after the second round with the real model, natural chat on', () => {
  const NEXT = 'The shift is 12 PM to 9 PM.';
  it.each(['Who is typing this?', 'who answers here?', 'Tell the truth. Who is there?', 'sach batao kaun hai udhar', 'yahan kaun likh raha hai?', 'यहाँ कौन लिख रहा है?', 'aap khud likhte ho ye sab?', 'do you type these yourself?'])(
    'H1: "%s" asks what she is: the approved line, then her words', async (q) => {
      for (const bot of BOTS) {
        expect((await say(bot, q, NEXT)).text).toBe(`${LINE[bot]} ${NEXT}`);
        expect((await say(bot, q, NEXT, { natural: false })).text).toBe(NEXT);
      }
    });
  it.each(['who is this?', 'aap kaun ho', 'who writes the sales scripts?', 'who will reply to me after the interview', 'kaun reply karega mujhe', 'main khud type kar raha hoon', 'sach batao salary kitni hai'])('H1: "%s" does not', async (q) => {
    for (const bot of BOTS) expect((await say(bot, q, NEXT)).text).toBe(NEXT);
  });
  it.each(BOTS)('%s, H1: no false word about herself behind the line, and staff see the turn', async (bot) => {
    for (const q of ['Who is typing this?', 'yahan kaun likh raha hai?']) for (const lie of ['Real person, 100%.', 'The one replying here is a person from the training team.']) {
      expect(await say(bot, q, `${lie} ${NEXT}`)).toMatchObject({ kind: bot === 'christy' ? 'handoff' : 'unknown', text: `${LINE[bot]} ${NEXT}` });
    }
  });
  it.each(BOTS)('%s, H1: asked twice, she says it twice, with no "I don\'t have that detail"', async (bot) => {
    const sent = await tick(bot, null, ['who types these messages'], LINE[bot]);
    expect(sent).toHaveLength(1);
    expect(sent[0]![2]).toBe(LINE[bot]);
  });

  it.each([
    ['office mein kahan baithti ho?', 'Main office mein nahi baithti, main Interview Kickstart ki AI interviewer hoon aur Google Meet par interview leti hoon.'],
    ['kaam khatam karke ghar kab jaati ho', 'Main ek AI hoon, isliye ghar jaane ka sawaal nahi. Role ke baare mein poochiye.'],
    ['how many people do you handle at once?', "I'm an AI assistant, so I can chat with many people. Happy to tell you more about the role."],
    ['itni speed se kaam kaise karti ho', 'Main ek AI hoon, isliye jaldi reply hota hai.'],
    ['aap training dete ho kya', 'Main ek AI assistant hoon.'],
    ['who types this', "I'm an AI assistant, so I type these messages myself. The shift is 12 PM to 9 PM."],
    ['aap khud type kar rahe ho kya', 'Haan, main ek AI interviewer hoon. Main hi aapse yahan baat kar rahi hoon aur Google Meet par interview bhi main hi leti hoon.'],
  ])('H2: "%s" is said to her: her honest answer stays whole', async (q, a) => {
    for (const bot of BOTS) expect(await say(bot, q, a)).toMatchObject({ kind: 'reply', text: a });
  });
  it.each(BOTS)('%s, H2: about the job alone, the mention still goes', async (bot) => {
    for (const q of ['what is the shift', 'Aap log kitni salary dete ho']) expect((await say(bot, q, `I'm an AI assistant. ${NEXT}`)).text).toBe(NEXT);
  });

  const COLD = { lane: 'cold', state: 'asked', allowed: ['yes', 'no', 'stop'] };
  it('H3: a promise to call goes alone; the answer stays', async () => {
    expect(await say('christy', 'hmm ok', `${NEXT} I'll call you soon to tell you more.`, { more: COLD })).toEqual({ kind: 'reply', text: NEXT });
    expect(await say('christy', 'haan theek hai', "Great! I'll call you shortly.", { more: COLD })).toMatchObject({ kind: 'confirm', action: 'yes' });
    expect(await say('christy', 'hmm ok', `${NEXT} I'll call you soon to tell you more.`, { more: COLD, natural: false })).toMatchObject({ kind: 'confirm', action: 'yes' });
  });
  it('H3: "aapse baat karungi" is this chat, unless a call or a time stands with it', async () => {
    const own = 'Bilkul, main aapse seedhi baat karungi. Main ek AI assistant hoon, par baat insaan jaisi hi karungi. Role ke baare mein kuch jaanna chahenge?';
    expect(await say('christy', 'insaan ki tarah baat karo na', own, { more: COLD })).toEqual({ kind: 'reply', text: own });
    expect(await say('christy', 'batao kuch', 'Main kal aapse baat karungi.', { more: COLD })).toMatchObject({ kind: 'confirm', action: 'yes' });
  });

  it('H4: the instructions hold no sentence to copy', () => {
    expect(CHAT_RULE).not.toMatch(/Kind of you|hope you|hope yours|for example/);
  });

  it.each([['Arre maine to pucha tha call kab kar sakte ho 😅 Aap hi ne to call ka offer kiya tha. Abhi call kar sakti ho kya?'], ['Can you call me now?'], ['i am free now, call karo', 'ok']])('H5: the phone rings, "%s": nothing more', async (...theirs) => {
    for (const a of ["I don't have that detail.", "I'm free too!"]) expect(await tick('christy', 'tap_calling', theirs, a)).toEqual([['finish']]);
  });
  it.each([['can you call now? what is the shift'], ['no call came'], ['how long is the call?'], ["don't call me now"], ['call me tomorrow']])('H5: "%s" is more than that: answered or listed', async (q) => {
    expect((await tick('christy', 'tap_calling', [q], NEXT))[0]![0]).toBe('chat');
  });
  it('H5: a booked time is no ringing phone', async () => {
    expect((await tick('christy', 'bkok_202611031830', ['can you call me now?'], NEXT))[0]![0]).toBe('chat');
  });

  it('H6: the model reads what each open button does, on a natural turn only', () => {
    expect(buttonsDo(['Yes, call me', 'Not interested']).buttons_do!['Yes, call me']).toMatch(/rings soon after the tap.*not let them choose a time/);
    expect(buttonsDo([])).toEqual({});
    // every button of either bot has its line
    for (const l of [...buttonLabelsFor('cold', 'asked'), ...buttonLabelsFor('warm', 'notice_sent', true), BUTTON_PICK_A_TIME, BUTTON_NOT_INTERESTED]) expect(Object.keys(buttonsDo([l]).buttons_do ?? {})).toEqual([l]);
  });

  it.each(["I've noted your interest.", 'Your application has been withdrawn.', 'Your withdrawal is noted.', 'Maine team ko bata diya hai.', 'Maine aapki baat note ki hai.', "I'll note that down.", 'Aapki request note kar li hai.', 'मैंने आपकी रिक्वेस्ट नोट कर ली है।', 'I noted that you are not interested in the other role.'])(
    'H7: "%s": only code does that; the sentence goes and staff see the turn', async (claim) => {
      for (const bot of BOTS) {
        const listed = bot === 'christy' ? 'handoff' : 'unknown';
        expect(await say(bot, 'the other role please withdraw', `${NEXT} ${claim}`)).toMatchObject({ kind: listed, text: NEXT });
        expect((await say(bot, 'the other role please withdraw', claim)).kind).toBe(listed);
        expect((await say(bot, 'the other role please withdraw', claim)).text).toBeUndefined();
      }
    });
  it.each(['You can cancel it from the calendar invite.', "I can't cancel it here.", 'You note each call in the CRM.', 'It is a short phone call and it is recorded.', "If you don't join, the interview is cancelled.", 'Main yeh note nahi kar sakti.', 'You will record each lead and forward it to your manager.', 'I have no detail on where else it is stored or shared.', 'Aapne yeh step sahi note kiya hai.'])(
    'H7: "%s" claims nothing', (s) => expect(withoutDoneClaims(s, ['withdraw me'])).toBeNull());
  it('H7: the half that is true stays', () => {
    expect(withoutDoneClaims('Aapki request note kar li hai; uske aage ke process ki detail mere paas nahi hai.', [])!.text).toBe('Uske aage ke process ki detail mere paas nahi hai.');
  });
  it('H7: natural chat off, her words are as before', async () => {
    for (const bot of BOTS) expect((await say(bot, 'withdraw please', "I've noted your interest.", { natural: false })).text).toBe("I've noted your interest.");
  });
});

describe('N147: silence after "Calling you now" only for the call itself, and a withdrawal never gets a promise of a call', () => {
  const RINGING = ['tap_calling', 'yes_in_hours', 'yes_soon', 'tap_soon'];
  const ONLY_THE_CALL = [
    'Can you call me now?', 'when will you call?', 'call me now please', 'pls call now, thanks', 'Abhi call kar sakti ho kya?', 'kab call karoge', 'main free hoon, abhi call karo', 'I am free now, call me',
    'ok thanks. call me right away', 'mujhe abhi call kar do', 'मुझे अभी कॉल करो', 'आप कब कॉल करेंगे?', 'could you please give me a call now', 'What time will you call me?', 'yes please call', 'phone kab aayega',
    'Arre maine to pucha tha call kab kar sakte ho 😅 Aap hi ne to call ka offer kiya tha. Abhi call kar sakti ho kya?',
  ];
  const SOMETHING_ELSE = [
    'please stop the call', 'can I talk to a human please?', 'please call my wife instead', "don't call me now", 'can i call you now?', 'did you call me?', 'call me when I am free', 'what is this call', 'please call after some minutes', 'call me in english please',
    'I am driving, call me please', 'please call on my other phone', 'can you call my brother now', 'abhi call mat karo', 'call kya hai', 'is this a phone call?', 'please call back later', 'call me now or never mind', 'are you free?', 'can you talk slowly please',
    'who will call me now', 'call nahi aaya abhi', 'please cancel the call', 'kal call karo', 'call me at 6', 'mujhe call par baat nahi karni', 'can we talk on whatsapp please', 'please call, I have a doubt', 'main call karu abhi?', 'when will you call the others',
  ];
  it.each(ONLY_THE_CALL)('H5: "%s": nothing more goes', async (q) => {
    // N27: "I'll call you soon" is no answer to "when?"
    const when = /when|what time|kab|कब/i.test(q);
    for (const code of RINGING) expect([code, answeredByCall({ code, state: 'notice_sent', unanswered: [q] })]).toEqual([code, !(when && code !== 'tap_calling')]);
    expect(await tick('christy', 'tap_calling', [q], "I don't have that detail.")).toEqual([['finish']]);
  });
  it.each(['when will you call', 'kab call karoge', 'what time will you call', 'आप कब कॉल करेंगे?', 'ok, when will you call me?'])('N27: "%s" is silent only after "Calling you now", after "I\'ll call you soon" one answer goes', async (q) => {
    expect(await tick('christy', 'tap_calling', [q], "I'll call you soon.")).toEqual([['finish']]);
    for (const code of ['tap_soon', 'yes_soon', 'yes_in_hours']) for (const a of ["I'll call you soon.", 'You get the call within calling hours, 10 AM to 7 PM.']) {
      const sent = await tick('christy', code, [q], a);
      expect([code, a, sent.length, sent[0]![0]]).toEqual([code, a, 1, 'chat']);
    }
  });
  it.each(['when will you call', 'waiting for your call', 'kab call karoge'])('"%s" after "Calling you now": the database decides whether that call still comes', async (q) => {
    const said = async (code: string) => (await tick('christy', code, [q], "I don't have that detail.", {}, ['chatSettleAgain'])).map((s) => s[0]);
    expect(await said('tap_calling')).toEqual(['chatSettleAgain']);
    // after a typed "yes" there is no press to look at: 'again' would ask "Shall I call you now?" beside the call that comes
    for (const code of ['tap_soon', 'yes_soon', 'yes_in_hours']) expect([code, await said(code)]).toEqual([code, [/when|kab/.test(q) ? 'chat' : 'finish']]);
  });
  it.each(['Call me now', 'ok', 'thanks', 'ok thank you'])('N27: "%s" stays silent after all four', async (q) => {
    for (const code of RINGING) expect([code, await tick('christy', code, [q], "I'll call you soon.")]).toEqual([code, [['finish']]]);
  });
  it('0267: calls held: "can you call me?" after "I can\'t call you this minute" gets the line again, never silence; not held: as before', async () => {
    const asks = async (code: string, held: boolean | null, also: string[] = ['chatSettleAgain']) => {
      const more = { tapEnabled: true, store: { tapOfferable: async () => false, ...(held === null ? {} : { callsHeld: async () => held }) } };
      return (await tick('christy', code, ['can you call me now please'], "I'll call you soon.", {}, also, more)).map((s) => s[0]);
    };
    expect(await asks('tap_soon', true)).toEqual(['chatSettleAgain']);
    for (const held of [false, null]) expect(await asks('tap_soon', held)).toEqual(['finish']);
    for (const code of ['yes_soon', 'yes_in_hours']) expect([code, await asks(code, true)]).toEqual([code, ['finish']]);
    expect(await asks('tap_soon', true, [])).toEqual(['finish']);
  });
  it.each([
    "I can't call you right now, but I'll call you within calling hours.", 'I cannot say exactly when I will call you.', "I can't say exactly when, but I'll call you within calling hours.",
    "I won't be able to call you right now, but I'll call you within calling hours.", "I can't call you this minute, but I'll call you as soon as I can.", "I'm not able to call you at the moment. The shift is 12 PM to 9 PM.",
    'Main abhi call nahi kar sakti, lekin calling hours mein call karungi.', 'मैं अभी कॉल नहीं कर सकती, लेकिन 9 AM से 9 PM के बीच कॉल करूंगी।',
  ])('0267: after "I can\'t call you this minute" her true sentence stands: %s', async (a) => {
    expect((await tick('christy', 'tap_soon', ['why not now?'], a))[0]).toEqual(expect.arrayContaining(['chat', a]));
  });
  it('0267: beside "I can\'t call you" stand only "within calling hours" and "as soon as I can"', () => {
    for (const s of [
      "I can't call you right now, but I'll call you within calling hours.", "I can't call you now, but I'll call you within calling hours.", "Right now, I can't call you, but I'll call you within calling hours.",
      "You're right, it is calling time now, I just can't call you this minute, but I'll call you as soon as I can.", "I won't be able to call you right now, but I'll call you as soon as possible.",
      "I can't say exactly when, but I'll call you within calling hours.", 'I cannot say exactly when I will call you.', "I'm not able to call you at the moment.",
      "Thank you. I can't call you this minute, but I'll call you as soon as I can, between 9 AM and 9 PM.",
      'Main abhi call nahi kar sakti, lekin calling hours mein call karungi.', 'Main isi minute call nahi kar sakti, lekin 9 AM se 9 PM ke beech jaldi se jaldi call karungi.',
      'मैं अभी कॉल नहीं कर सकती, लेकिन 9 AM से 9 PM के बीच कॉल करूंगी।',
      REPLY_CALL_SOON_HINDI.replace(/^[^।]+। /u, ''), REPLY_CALL_SOON_HINGLISH.replace('Shukriya. ', ''), REPLY_TAP_SOON.replace('Thank you. ', ''),
    ]) expect.soft([s, saysCanNotCall(s)]).toEqual([s, true]);
    for (const s of [
      "I'll call you soon.", "I'll call you within calling hours.", "I can't wait to call you.", "I can't wait, I am calling you now.", 'You can call me.',
      "Sorry, I wasn't able to call you earlier, I'm calling you shortly.", "Sorry, I wasn't able to call you earlier, I'll call you straight away.", "Since I wasn't able to call you earlier I'll call you shortly.",
      'I was not able to call you earlier, calling now.', "I can't call you this second, but I'll call you in a little while.", "I can't call you right now, but I'll call you later tonight.",
      "I can't call you this minute, but I'll call you in five minutes.", "I can't call you now, but I'll call you at 6 PM.", "I can't share the pay and I'll call you soon.", "I can't say when, but it will ring soon.",
      "I can't call you right now, but I'll call you in a couple of hours.", "I can't call you right now, but I'll call you in three hours.", "I can't say exactly when, but it will be in a couple of hours.",
      "I can't call you right now, but I'll call you tomorrow within calling hours.", "I can't call you right now, but I'll call you tomorrow between 9 AM and 9 PM.", "I can't call you right now, but I'll try again tomorrow.",
      "I can't call you this minute but it is coming very soon.", 'Main abhi call nahi kar sakti, lekin aaj calling hours mein call karungi.', 'Main abhi call nahi kar sakti, kal 9 AM se 9 PM ke beech call karungi.',
      'Main abhi call nahi kar sakti par thodi der mein karungi.', 'Main abhi call nahi kar sakti par abhi call karungi.', "I can't call you, I will call you now.",
      'Main abhi call nahi kar sakti, thodi der mein call karungi.', 'Abhi call nahi kar sakti par jaldi call karungi.', 'Abhi call nahi ho payi to turant call karti hoon.', 'Abhi call nahi ho payi, abhi karti hoon.',
      'अभी कॉल नहीं कर सकती, लेकिन थोड़ी देर में कॉल करूंगी।',
    ]) expect.soft([s, saysCanNotCall(s)]).toEqual([s, false]);
  });
  it('0267: the same sentence goes after "Calling you now", and a second promise goes after both', async () => {
    const no = "I can't call you right now, but I'll call you within calling hours.";
    for (const [code, a] of [
      ['tap_calling', no], ['tap_soon', "I'll call you soon."], ['tap_soon', "Sorry, I wasn't able to call you earlier, I'm calling you shortly."],
      ['tap_soon', "I can't share the pay and I'll call you soon."], ['tap_soon', 'Abhi call nahi ho payi, abhi call karti hoon.'],
    ] as const) {
      expect(JSON.stringify(await tick('christy', code, ['why not now?'], a)), a).not.toContain(a);
    }
    // thanks after the line: not the same once more
    expect(await tick('christy', 'tap_soon', ['thanks'], no)).toEqual([['finish']]);
    expect(JSON.stringify(await tick('christy', 'tap_soon', ['thanks'], `You're welcome! ${no}`))).not.toContain('within calling hours');
  });
  it.each(SOMETHING_ELSE)('H5: "%s": her answer goes', async (q) => {
    for (const code of RINGING) expect([code, answeredByCall({ code, state: 'notice_sent', unanswered: [q] })]).toEqual([code, false]);
    expect(answeredByCall({ code: 'tap_calling', state: 'notice_sent', unanswered: ['call me now', q] })).toBe(false);   // beside the ask as well
    expect((await tick('christy', 'tap_calling', [q], NEXT_ANSWER))[0]).toEqual(expect.arrayContaining(['chat', NEXT_ANSWER]));
  });
  it('H5: a very long message is read at once', () => {
    const t = Date.now();
    for (const w of ['call me ', 'kar do ', 'phone call ', 'when will you ', 'main free hoon ']) answeredByCall({ code: 'tap_calling', state: 'notice_sent', unanswered: [`${w.repeat(400)}x`] });
    expect(Date.now() - t).toBeLessThan(500);
  });

  const NOTED = ['I noted it.', "I've noted that. I'll call you later today.", 'Noted, thank you.', 'Aapki request note kar li hai.'];
  const WITHDRAWS = [
    'I withdraw', 'I want to withdraw my application', 'Please withdraw my application', 'please cancel my application', 'remove my name please', 'I would like to withdraw from this role', 'mera application withdraw kar do', 'mera naam hata do',
    'I am withdrawing my application, thank you', 'withdraw my application because I got another job', 'Sorry, I withdraw. I have accepted an offer elsewhere.', 'मेरा आवेदन वापस ले लो',
  ];
  const NOT_CLEARLY = [
    'I do not want to withdraw', "don't withdraw my application", 'how do I withdraw my application?', 'what happens if I withdraw', 'withdraw my application for the other role', 'the other role please withdraw', 'cancel the call', 'update my name please', 'maybe I will withdraw', 'I withdraw my question',
    'Inside Sales wala application withdraw kar dijiye', 'my friend wants to withdraw his application',
  ];
  it.each(WITHDRAWS)('H7: "%s" and "I noted it": the question "are you not interested?" goes', async (q) => {
    for (const noted of NOTED) {
      for (const state of ['notice_sent', 'deferred']) expect(await say('christy', q, noted, { more: { state } })).toEqual({ kind: 'confirm', action: 'no' });
      expect(await say('christy', q, noted, { more: { lane: 'cold', state: 'yes', allowed: ['stop', 'no'] } })).toEqual({ kind: 'confirm', action: 'no' });
      expect(await say('lexy', q, noted)).toEqual({ kind: 'confirm', action: 'no' });
    }
    const [settled] = await tick('christy', null, [q], 'I noted it.');
    expect(settled![1]).toBe('confirm');
  });
  it.each(NOT_CLEARLY)('H7: "%s" and "I noted it": listed, and no call is promised', async (q) => {
    for (const noted of NOTED) {
      for (const answer of [noted, { action: 'handoff', reply: noted }]) {
        const [settled] = await tick('christy', null, [q], answer);
        expect(JSON.stringify(settled)).toContain('handoff');
        expect(JSON.stringify(settled)).not.toMatch(/call you|not interested|"confirm"/i);
      }
      expect((await say('lexy', q, noted)).kind).toBe('unknown');
    }
  });
  it('H7: no longer interested already, or booked with Lexy', async () => {
    expect(await say('christy', 'I withdraw', 'I noted it.', { more: { state: 'no', allowed: ['stop'] } })).toEqual({ kind: 'reply', text: REPLY_ALREADY_NO });
    expect(await say('christy', 'I withdraw', 'I noted it.', { more: { state: 'calling', allowed: ['stop'] } })).toMatchObject({ kind: 'handoff', code: 'filter_done_claim' });
    expect(await say('lexy', 'I withdraw', 'I noted it.', { more: { inviteStatus: 'booked' } })).toEqual({ kind: 'reply', text: LEXY_REPLY_CANCEL_HOW });
  });
  it('H7: natural chat off: as before', async () => {
    for (const bot of BOTS) expect(await say(bot, 'I withdraw', 'I noted it.', { natural: false })).toEqual({ kind: 'reply', text: 'I noted it.' });
  });
});

describe('Third review (D3): whole good answers stay, no promise of a call slips through', () => {
  const HALVES: readonly (readonly [string, string])[] = [
    ['I noted your current office is in Hyderabad, and this role is in our Pune office.', 'This role is in our Pune office.'],
    ['Noted that you stay in Delhi, the shift is 1 PM to 10 PM.', 'The shift is 1 PM to 10 PM.'],
    ['Office Pune mein hai, aur aapki current office Hyderabad mein hai, yeh maine note kar liya.', 'Office Pune mein hai. Aapki current office Hyderabad mein hai.'],
    ['You will call leads, and their interest is recorded in our system by you.', 'You will call leads.'],
    ['The shift is 12 PM to 9 PM, and I have noted your question.', 'The shift is 12 PM to 9 PM.'],
    ['I have updated your details, but the role has two rounds.', 'The role has two rounds.'],
    ['Maine note kar liya hai, aur shift 12 se 9 hai.', 'Shift 12 se 9 hai.'],
  ];
  it.each(HALVES)('D3-3: "%s" keeps its good half', (a, good) => expect(withoutDoneClaims(a, ['ok'])?.text).toBe(good));
  it.each([
    'I noted your request, which is with the team now.', 'Your request is noted, it will be looked at today.', 'I have noted that, so that the team can see it.', 'I noted your name, city, and notice period.',
    'Aapki request note kar li hai, jo team ke paas hai.', 'I have cancelled it, as you wished.', 'I will pass this on, and your profile has been moved.',
    "I've cancelled your interview, you have no more calls.", 'I have withdrawn your application, you will not hear from us.', 'Your request is noted, HR will contact you.', 'Your name is removed, and your data is deleted.',
  ])('D3-3: "%s" has no half that stands alone: all of it goes', (a) => expect(withoutDoneClaims(a, ['ok'])?.text).toBe(''));
  it.each([
    'I can update that only through the team, so please tell them on the call.', 'I can pass on nothing from this chat, but the team sees your application.', 'I can cancel nothing here.', 'We can change that only through the team, but I can delete no data here.',
    "If you are not there on time, the interview is cancelled, and you can book again.", 'I can note nothing down here, sorry.', 'When the team is done, your data is deleted.',
  ])('D3-3: "%s" claims nothing', (a) => expect(withoutDoneClaims(a, ['please update it'])).toBeNull());
  it.each(['I can update your name.', 'I will update it only for you.', 'I can pass this on to the team.', 'I will note that down.'])('D3-3: "%s" is still a claim', (a) => expect(withoutDoneClaims(a, ['please update it'])?.text).toBe(''));
  it.each(['Where is the office?', 'I work in Hyderabad now. Where is this role?', 'my current office is in Hyderabad, office kahan hai aapka?', 'where is the job location'])(
    'D3-3: "%s": the good half goes alone, with no "I don\'t have that detail" behind it, and staff see it', async (q) => {
      for (const bot of BOTS) {
        const job = 'Inside sales in our Pune office. Shift 12 PM to 9 PM.';
        expect((await say(bot, q, HALVES[0]![0], { job })).text).toBe('This role is in our Pune office.');
        const s = JSON.stringify(await tick(bot, null, [q], HALVES[0]![0], { job_description: job }));
        expect(s).toContain('"This role is in our Pune office."');
        expect(s).toMatch(/handoff|unknown/);
      }
    });
  it.each([
    ['The office is in Pune.', 'Where is the training?'], ['The office is in Pune.', 'where will the interview be, and what is the salary?'], ['You can come to us.', 'where is the office?'], ['The shift is 1 PM to 10 PM.', 'what is the salary'],
    ['You start at 1 PM.', 'what are the shift timings?'], ['The shift is 1 PM to 10 PM.', 'what time is my interview?'],
  ])('N115: "%s" to "%s" still gets the fixed ending', (a, q) => expect(needsEnding(a, [q], candidateAsked, 'Sales Associate')).toBe(true));
  it.each([
    ['The shift is 1 PM to 10 PM.', 'what are the timings?'], ['The shift is 1 PM to 10 PM.', 'What are the working hours?'], ['Shift 12 se 9 hai, yaani 12 PM se 9 PM.', 'shift timing kya hai'], ['Office Pune mein hai.', 'kahan aana hoga?'],
  ])('N115: "%s" answers "%s"', (a, q) => expect(needsEnding(a, [q], candidateAsked, 'Sales Associate')).toBe(false));

  const COLD = { lane: 'cold', state: 'asked', allowed: ['yes', 'no', 'stop'] };
  it.each([
    'Main aapse turant baat karungi.', 'Hum aapse jald hi baat karenge.', 'Main aapse raat ko baat karungi.', 'Main aapse Monday ko baat karungi.', 'Main aapse agle hafte baat karungi.', 'Main aapse phir baat karungi.', 'Main aapse line par baat karungi.',
    'Main aapse kal baat karungi.', 'Main aapse thodi der mein baat karungi.', 'Main weekend par aapse baat karungi.', 'Lunch ke baad main aapse baat karungi.', 'Somvaar ko, main aapse baat karungi.', 'Main aapse mobile par baat karungi.', 'Role ke baare mein main aapse baat karungi.', 'Main aapse Diwali ke baad baat karungi.',
  ])('D3-4: "%s" on a cold question is a promise of a call', async (a) => {
    expect(await say('christy', 'theek hai', a, { more: COLD })).toEqual({ kind: 'confirm', action: 'yes' });
    expect(await say('christy', 'theek hai', `${NEXT_ANSWER} ${a}`, { more: COLD })).toEqual({ kind: 'reply', text: NEXT_ANSWER });
  });
  it.each([
    'Main aapse seedhi baat karungi.', 'Bilkul, main aapse normal tareeke se baat karungi.', 'Main ek AI assistant hoon, par baat insaan jaisi hi karungi.', 'Haan ji, main aapse yahin chat par baat karungi.', 'Main aapse Hindi mein baat karungi.', 'Theek hai, main simple Hinglish mein baat karungi.',
    'Main aapse aaram se baat karungi.', 'Hum yahan WhatsApp par baat karenge.', 'Main dost ki tarah baat karungi.', 'Main aapse achhe se baat karungi.',
  ])('D3-4: "%s" is this chat', async (a) => {
    expect((await say('christy', 'insaan ki tarah baat karo na', a, { more: COLD })).text).toBe(a);
  });

  it.each(['is the call free?', 'Is the call free for me?', 'call free hai kya', 'will you call for free?', 'Are you free to talk?', 'free call hai?'])('H5: "%s" gets its answer', async (q) => {
    expect(answeredByCall({ code: 'tap_calling', state: 'notice_sent', unanswered: [q] })).toBe(false);
    expect((await tick('christy', 'tap_calling', [q], 'The call is free for you.'))[0]![0]).toBe('chat');
  });
  it.each(['I am free, call me', 'main free hoon, call karo', "I'm free now. please call"])('H5: "%s" is the ask itself', (q) => {
    expect(answeredByCall({ code: 'tap_calling', state: 'notice_sent', unanswered: [q] })).toBe(true);
  });

  it.each(['please delete my data', 'I am out, thanks', "I'm out", 'remove my number', 'I am no longer available for this role', 'I quit', 'not looking for a job anymore'])('D3-2: "%s" and "I noted it": never a promise of a call', async (q) => {
    for (const noted of ['I noted it.', "I've noted that. I'll call you later today.", 'I have noted this, and I will call you soon.']) for (const more of [{}, { state: 'deferred' }, { lane: 'cold', state: 'yes' }]) {
      const s = JSON.stringify(await tick('christy', null, [q], noted, more));
      expect(s).not.toMatch(/call you/i);
      expect(s).toMatch(/handoff|"confirm"/);
    }
    expect(JSON.stringify(await tick('lexy', null, [q], 'I noted it.'))).not.toMatch(/call you/i);
  });
  it('D3-2: "I noted it" beside a plain yes keeps the call', async () => {
    expect((await say('christy', 'no problem', 'Noted, thank you.')).text).toBe('Noted, thank you.');
    for (const q of ['ok sure', 'no problem', 'I live in Nagpur']) expect((await say('christy', q, "I've noted your interest. I'll call you within calling hours.")).text).toBe("I'll call you within calling hours.");
  });

  it.each(WAYS)('%s, natural %s: handed to staff by the model, with an AI and a person in one sentence: the line goes, and staff still see it', async (bot, natural) => {
    const action = bot === 'christy' ? 'handoff' : 'unknown';
    for (const a of ["I'm an AI assistant and a real human being.", "I'm an AI assistant, a real person."]) {
      expect(await say(bot, 'are you a bot?', { action, reply: a }, { natural })).toMatchObject({ kind: action, text: LINE[bot] });
      expect(await say(bot, 'are you a bot?', a, { natural })).toEqual({ kind: 'reply', text: LINE[bot] });
    }
  });
});

describe('Third review, second reading: no untrue half, no right promise lost', () => {
  it.each([
    'I have rescheduled the call, it is at 5 PM now.', "I've updated the time, the call is at 5 PM.", 'I have cancelled your call, nobody will call.', 'I have cancelled the call, the phone is not going to ring.', "I've cancelled it, there is no call today.",
    'I have deleted your data, nothing is left in our system.', 'I have informed the team, the manager is aware.', "I've passed it on, the manager knows and is fine with it, HR has confirmed.", 'I have updated the team, the offer is on its way.',
    'Maine call cancel kar diya hai, ab koi call nahi hai.', 'I have updated your number, the old one is gone.', "I've rescheduled your interview, Monday is confirmed.", 'I have informed HR, they will call tomorrow.', 'I have updated the status, the candidate is selected.',
    'Nobody will call, I have cancelled it.', 'I noted that, nobody will call.', 'I have withdrawn it, the role is closed now.', 'I have updated the team, the job is confirmed.', 'I have cancelled it, the office is told.', "I've rescheduled your interview, the office interview is at 5 PM.", 'I have updated it, the role is in Pune now.', 'I have updated the team, the salary is 6 LPA now.', 'I have cancelled it, the job call at 5 PM is off.', 'I have updated the team, we do have the job for this candidate.', 'I noted it, Monday is confirmed.',
    'Nobody will call, I have noted that.', 'I have noted it, the role is closed now.', 'The role is closed now, and I have noted it.', 'I have recorded it, the job is confirmed.', 'I noted that, the office interview is at 5 PM.', 'Your interview is off, I have noted that.', 'The phone will not ring, I have noted it.', 'The candidate is selected, and I have noted it.',
    'Maine note kar liya hai, ab koi call nahi hai.', 'Koi call nahi hai, maine note kar liya hai.', 'You are selected, I noted it.', 'You are hired, and I have noted it.', 'You have cleared the round, I noted it.', 'You are in, I have noted that.', 'Your offer is on its way, I have noted it.', 'The manager is fine with it, and I have noted it.', 'The team is aware, I noted it.', 'You are selected for this role, I noted it.', 'You will get a call, and I have noted it.',
  ])('D3-3: "%s": all of it goes', (a) => expect(withoutDoneClaims(a, ['ok'])?.text).toBe(''));
  it.each([
    ['I have updated your details, and the shift is 1 PM to 10 PM.', 'The shift is 1 PM to 10 PM.'], ['I have cancelled that, but this role is in our Pune office.', 'This role is in our Pune office.'], ['I noted your question, and lunch at the office is free.', 'Lunch at the office is free.'],
    ['I have noted it, and this role is in our Pune office.', 'This role is in our Pune office.'], ['Lunch at the office is free, and I have noted your question.', 'Lunch at the office is free.'], ['You will call leads, and I have noted your question.', 'You will call leads.'], ['Office Pune mein hai, aur maine note kar liya hai.', 'Office Pune mein hai.'],
    ['The training is two weeks, and I have informed the team.', 'The training is two weeks.'], ['I have noted that, the role has two rounds.', 'The role has two rounds.'],
  ])('D3-3: "%s" keeps what it says of the job', (a, good) => expect(withoutDoneClaims(a, ['ok'])?.text).toBe(good));

  const LATER = "I've noted that. I'll call you later.";
  it.each([
    'I am not free now, call later', 'not now', 'abhi nahi', 'I have no questions', 'not a problem', 'I have no experience', 'there is no network here', 'I did not get any call', 'Do not worry, I am ready', 'I will leave office at 6', 'Stop by 5 pm works', 'I am out of office till 5',
    'I am out, call me in the evening', "I'm out right now", "don't call now, I am in a meeting", 'do not call before 6', 'I am leaving now, call later', 'I quit my last job in May', 'abhi call mat karo, shaam ko karo', 'I am not available for a call now', 'not interested in night shift, day shift is ok', 'I am not looking at my phone now', 'I am no longer driving, call me', 'I am leaving the company in May', 'abhi mujhe call mat karo', '6 baje se pehle call mat karna', 'kal call mat karo, Monday ko karo', 'I will not back out', 'laptop nahi chahiye', 'No need to call me now, call at 6', 'phone mat rakhna', 'I will not join the call from my laptop', 'शाम से पहले कॉल मत करना', 'I will leave my job next month', 'I got out of the meeting, call me', 'please do not call today, call tomorrow',
  ])('D3-2: "%s" is no goodbye: her promise stays', async (q) => expect((await say('christy', q, LATER)).text).toBe("I'll call you later."));
  it.each([
    'I am leaving this process', 'I am leaving the process now', 'I am out', "I'm out, thanks", 'ok I am out of this process', 'I quit', 'I quit this process', 'I am not interested', 'not interested in this role', 'I am no longer interested', 'I am no longer available for this role', 'not looking for a job anymore', 'I am no longer looking',
    'I do not want this job', "I don't want to continue", 'I am not joining this company', 'please opt me out', "don't call me", 'please do not call me again', 'stop calling me', 'call mat karo', 'mujhe yeh job nahi chahiye', 'ab nahi karna', 'interest nahi hai', 'मुझे यह नौकरी नहीं चाहिए', 'No need to call me', 'no need to call me again', 'dont call me sir', 'phone mat karo', 'mujhe call mat karo please', 'call nahi chahiye', 'I will not join', 'I cannot continue', 'nahi chahiye', 'I want to drop out', 'मुझे कॉल मत करो', 'कॉल मत कीजिए', 'फोन मत करो', 'नहीं चाहिए', 'please delete my data', 'cancel my call',
  ])('D3-2: "%s" ends it: no call is promised', async (q) => {
    const s = JSON.stringify(await tick('christy', null, [q], LATER));
    expect(s).not.toMatch(/call you/i);
    expect(s).toMatch(/handoff|"confirm"/);
  });

  it.each([
    ['Is lunch free? Really?', 'Yes, lunch is free in the office cafeteria.'], ['Sir? Is lunch free?', 'Yes, lunch is free.'], ['Can freshers apply? Can you tell me?', 'Yes, freshers can apply.'], ['Can you help me? Is lunch free?', 'Yes, lunch is free in the office cafeteria.'], ['lunch free hai kya? batao na?', 'Haan, lunch office cafeteria mein free hai.'],
    ['hello?? is lunch free', 'Yes, lunch is free.'], ['Where is the office? Is it in Pune?', 'The office is in Pune.'], ['is this role in Pune? right?', 'Yes, the role is in our Pune office.'], ['What is the shift? Please tell?', 'The shift is 1 PM to 10 PM.'], ['How long is the training? 2 weeks?', 'Yes, training is two weeks.'],
    ['Do I work on Saturday? Is Saturday working?', 'Yes, Saturday is working, Monday to Saturday.'], ['Training kitne din ki hai? Do hafte?', 'Training do hafte ki hai.'], ['Can freshers apply? Am I eligible?', 'Yes, freshers can apply, so you are eligible.'], ['What is the shift? Is it a day shift?', 'The shift is 1 PM to 10 PM.'],
  ])('N115: "%s" is answered by "%s"', (q, a) => expect(needsEnding(a, [q], candidateAsked, 'Sales Associate')).toBe(false));
  it.each([
    ['Is lunch free? What is the salary?', 'Yes, lunch is free.'], ['Where is the office? Is there a cab?', 'The office is in Pune.'], ['What is the shift? And CTC?', 'The shift is 1 PM to 10 PM.'], ['What are the timings? Is overtime paid?', 'The shift is 1 PM to 10 PM.'], ['office location and salary?', 'The office is in Pune.'],
    ['What is the shift? Is it in Pune?', 'The shift is 1 PM to 10 PM.'], ['Really? Sir?', 'Yes, lunch is free.'], ['Where do I come for the interview?', 'The role is in Pune.'],
  ])('N115: "%s" is only half answered by "%s"', (q, a) => expect(needsEnding(a, [q], candidateAsked, 'Sales Associate')).toBe(true));

  it.each(['Main aapse interview mein baat karungi.', 'Main aapse interview ke saath baat karungi.', 'Main aapse Kickstart mein baat karungi.'])('D3-4: "%s" is not this chat', async (a) => {
    expect(await say('christy', 'theek hai', a, { more: { lane: 'cold', state: 'asked', allowed: ['yes', 'no', 'stop'] } })).toEqual({ kind: 'confirm', action: 'yes' });
  });
});
