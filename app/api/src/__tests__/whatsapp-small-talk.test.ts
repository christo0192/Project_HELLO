/**
 * Honest small talk and one answer to one turn (rulings N106 to N108, N111, N114 to N119, N124, N126), both bots. The model is
 * scripted; all data is invented.
 */
import { describe, expect, it } from 'vitest';
import { isAiQuestion } from '../integrations/whatsapp/ai-answer.js';
import { candidateAsked, chatPromptVersionFor, proposeChatReply, sentencesOf, withoutActionName } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { lexyPromptVersionFor, proposeLexyReply } from '../integrations/whatsapp/lexy-chat.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { withoutAiLine } from '../integrations/whatsapp/natural-manners.js';
import { officeWithoutSource } from '../integrations/whatsapp/office-place.js';
import { asksSameTime, needsEnding, saysNoExactTime } from '../integrations/whatsapp/one-answer.js';
import { aiMention, claimsLife, withoutLife } from '../integrations/whatsapp/small-talk.js';
import { LEXY_REPLY_AI_DISCLOSURE, REPLY_AI_DISCLOSURE } from '../integrations/whatsapp/texts.js';
import { HER_QUESTIONS, LIFE_CLAIMS, ORDINARY_TURNS, RECORDED_CLAIMS, SHORT_CLAIMS, TRUE_LINES } from './fixtures/whatsapp-small-talk.js';

type Bot = 'christy' | 'lexy';
const BOTS: readonly Bot[] = ['christy', 'lexy'];
const WAYS = BOTS.flatMap((bot) => [true, false].map((natural): [Bot, boolean] => [bot, natural]));
const JOB = 'Inside sales. You will call people who asked about our courses. Shift 12 PM to 9 PM.';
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
async function tick(bot: Bot, code: string | null, theirs: string[], answer: string | { action: string; reply: string }, more: Record<string, unknown> = {}) {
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
    },
    bookEnabled: true, dailyTurns: 100, clock: () => new Date(NOW), log: () => undefined,
    chatDeps: { runner: { runDeepseek: async () => JSON.stringify(typeof answer === 'string' ? { action: 'reply', reply: answer } : answer) } },
  };
  await (bot === 'christy' ? runChatTick(deps as never) : runLexyChatTick(deps as never));
  return settled;
}

describe('N107: she never claims a human life', () => {
  it.each(both(LIFE_CLAIMS))('a claim: %s', (s) => expect(claimsLife(s)).toBe(true));
  it.each(both(TRUE_LINES))('no claim: %s', (s) => expect(claimsLife(s)).toBe(false));
  it.each(both(SHORT_CLAIMS))('asked "%s", "%s" leaves nothing: the approved line', (q, a) => {
    expect(withoutLife({ kind: 'reply', text: a }, turn(q)).text).toBe(REPLY_AI_DISCLOSURE);
  });
  it.each(WAYS)('%s, natural %s: the claim goes, the rest stays', async (bot, natural) => {
    const r = await say(bot, 'did you eat lunch?', 'Haha, yes, I had lunch at my desk. You can ask me about the role.', { natural });
    expect(r).toMatchObject({ kind: 'reply', text: 'You can ask me about the role.' });
    expect((await say(bot, 'What is the work?', 'You will call people who asked about our courses. I just got back from my lunch.', { natural })).text).toBe('You will call people who asked about our courses.');
  });
  it.each(WAYS)('%s, natural %s: honest words in Hindi stay as they are', async (bot, natural) => {
    const own = 'माफ़ कीजिए, इसकी जानकारी मेरे पास नहीं है।';
    expect((await say(bot, 'आपकी उम्र क्या है?', own, { natural })).text).toContain(own);
  });
  // N126: the eight recorded answers of the real model, natural chat off, in which a claim of a human life was taken out
  it.each([true, false].flatMap((natural) => RECORDED_CLAIMS.map((c) => [natural, ...c] as const)))('N126: natural %s, "%s": no AI line in front of what is left of "%s"', async (natural, q, a, left) => {
    expect(await say('christy', q, a, { natural })).toMatchObject({ kind: 'reply', text: left });
    // Lexy makes no phone calls, so her other filters may take more of it; what she sends has no AI line unless nothing is left
    const lexy = (await say('lexy', q, a, { natural })).text ?? '';
    expect([left, LEXY_REPLY_AI_DISCLOSURE]).toContain(lexy);
  });
  it.each(WAYS)('N126: %s, natural %s: the line goes when they also ask what she is, or when nothing is left', async (bot, natural) => {
    const own = 'Yes, I had lunch. The shift is 12 PM to 9 PM.';
    expect((await say(bot, ['did you eat lunch?', 'are you a bot? what is the shift?'], own, { natural })).text).toBe(`${LINE[bot]} The shift is 12 PM to 9 PM.`);
    expect((await say(bot, ['did you eat lunch?', 'what is the shift?'], own, { natural })).text).toBe('The shift is 12 PM to 9 PM.');
    expect((await say(bot, ['did you eat lunch?', 'and laptop dete ho kya?'], 'Yes, I had lunch. Laptop is given.', { natural, job: `${JOB} A laptop is given.` })).text).toBe('Laptop is given.');
    for (const a of ['Yes, I had lunch.', 'Yes, I had lunch. \u{1F642}']) expect((await say(bot, 'did you eat lunch?', a, { natural })).text, a).toBe(LINE[bot]);
  });
  it('N126: another question that lost its answer is still listed, and an action stays that action', () => {
    const two = { ...turn('did you eat lunch?'), unanswered: ['did you eat lunch?', 'what is the shift?'] };
    expect(withoutLife({ kind: 'reply', text: 'Yes, I had lunch. Thanks for asking.' }, two)).toEqual({ kind: 'handoff', text: 'Thanks for asking.' });
    expect(withoutLife({ kind: 'offer_now', text: 'Yes, I had lunch. I can call you now.' }, turn('did you eat lunch?'))).toEqual({ kind: 'offer_now', text: 'I can call you now.' });
    expect(withoutLife({ kind: 'send_link', text: 'Yes, I had lunch.' }, turn('did you eat lunch?'))).toEqual({ kind: 'send_link', text: null });
  });
  it('a question about the job is none about her', async () => {
    for (const q of ['khana free hai ya paise lagenge', 'do you give lunch?', 'office lunch milta hai?']) {
      expect((await say('christy', q, 'Yes, there is a canteen.', { job: `${JOB} There is a canteen.` })).text, q).toBe('Yes, there is a canteen.');
    }
  });
});

it('S72, N107: every part of a turn shows in the prompt version', () => {
  expect(chatPromptVersionFor(true, true, true, true, true)).toMatch(/^wa-chat-\d+-tap3-bk1-k1-s2-n2$/);
  expect(lexyPromptVersionFor(true, true, true)).toMatch(/^wa-lexy-\d+-k1-s2-n2$/);
});

describe('N106, N108: her honest AI words, natural chat on', () => {
  it.each(both(HER_QUESTIONS))('"%s" means her: "%s" goes as it is', (q, a) => expect(aiMention(a, turn(q))).toBe(a));
  it.each(['what did you study', 'how long have you been working in this company', 'aap kitne saal se yaha kaam kar rahe ho', 'how many people are you chatting with right now', 'aap kaha baithte ho office me', 'HR se baat ho rahi hai na meri?'])('"%s" means her, though a job word is in it', (q) => {
    const own = "I'm an AI assistant, so I don't have that to share.";
    expect(aiMention(own, turn(q))).toBe(own);
  });
  it.each(both(ORDINARY_TURNS))('"%s": her mention goes', (q, a) => expect(aiMention(a, turn(q)) ?? '').not.toMatch(/\bAI\b|एआई/));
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
  ])('asked about her: %s', (q) => expect(isAiQuestion(q)).toBe(true));
  it.each([
    'Will I have to call real people every day?', 'is the call recorded by a machine?', 'Do I talk to a person or a bot in this role?', 'Is my resume read by AI?', 'Is the job real?', 'Do you use AI tools in the job?',
    'When is the interview?', 'How many people will I call?', 'Is there an AI test?', 'is this real estate?', 'Can you call me at 5?',
    'Interview mein coding hai?', 'call par kya poochna hai aapko', 'interview kitne baje hai', 'interview mein AI ke baare mein poochenge?', 'Do I need a computer for the interview?', 'computer chahiye kya interview mein?',
    'Can I take the interview with a computer?', 'call mein kitna time lagta hai', 'Can another person join the call?', 'interview Google Meet par hai na?',
  ])('not about her: %s', (q) => expect(isAiQuestion(q)).toBe(false));
  it.each(WAYS)('%s, natural %s: the approved line goes in front of an answer that does not say it', async (bot, natural) => {
    expect((await say(bot, 'Will a real person interview me on the call?', 'It is recorded so the hiring team can review it.', { natural })).text).toContain(LINE[bot]);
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
});

describe('N111, N114: "unknown", and an office without a source', () => {
  it.each([
    ['Yeh detail unknown hai.', 'Yeh detail mere paas nahi hai.'], ['Mere paas yeh detail unknown hai.', 'Mere paas yeh detail nahi hai.'], ['Team size ka detail mere paas nahi hai, unknown.', 'Team size ka detail mere paas nahi hai.'],
    ['The result is unknown to me.', 'The result is not known to me.'], ['The start date is unknown.', 'The start date is unknown.'], ['Number unknown hai to bhi call utha lijiye.', 'Number unknown hai to bhi call utha lijiye.'],
  ])('%s', (a, b) => expect(withoutActionName(a)).toBe(b));
  it.each([
    ['Interview Kickstart ka office Bengaluru mein hai.', '', true], ['Our office is in Pune.', 'Office role in Pune', false], ['The Bangalore office is nice.', 'We are in Bengaluru.', false], ['हमारा ऑफिस पुणे में है।', '', true],
    ["I don't know if there is an office in Pune.", '', false], ['It is an office role.', '', false], ['If you are in Delhi, the office is far.', '', false], ['You will call people in Mumbai.', '', false],
  ])('%s', (s, source, found) => expect(officeWithoutSource(s, source)).toBe(found));
  it.each(WAYS)('%s, natural %s: the city goes, and comes with a source', async (bot, natural) => {
    const a = 'Interview Kickstart ka office Bengaluru mein hai.';
    expect((await say(bot, 'office kahan hai?', a, { natural })).text ?? '').not.toContain('Bengaluru');
    expect((await say(bot, 'office kahan hai?', a, { natural, job: `${JOB} Office in Bangalore.` })).text).toBe(a);
  });
});

describe('N115: no fixed ending beside words that fit', () => {
  it.each([
    ['What I can share is more about the role itself, if that helps.', 'Who can tell me the CTC?'], ["The difference is these people asked about our programmes themselves, so it's a warm call.", "So I'd be calling people who asked about programmes?"],
    ['Main aapki booking ka time dekh nahi sakti, wahi dekh lijiye.', 'slot kal 4 pm ka hi hai?'], ['If you like, you can still pick a time on the booking page.', 'Please pass my number to the hiring team?'],
  ])('%s', (words, q) => expect(needsEnding(words, [q])).toBe(false));
  it('words that answer nothing keep it', () => expect(needsEnding('No Google account is needed.', ['What is the salary?'])).toBe(true));
});

describe('N116 to N118: one answer to one turn', () => {
  it('a tap has answered: no second promise, and silence when nothing is open', async () => {
    expect(await tick('christy', 'tap_calling', ['Ok thik hai, 12 se 9 chalega'], "Perfect, thank you for confirming. I'll call you shortly within calling hours.")).toEqual([['finish']]);
    expect(await tick('christy', 'bkok_202611031830', ["Yes 6:30 pm works. Please confirm you'll call me at 6:30 then"], "Yes, I'll call you at the time you chose. If you'd like a different time, just tell me.")).toEqual([['finish']]);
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
    expect(await tick('christy', 'bkask_202611031830', ['Fine, tap 6:30 pm today then'], { action: 'schedule', reply: '' })).toEqual([['finish']]);
    expect((await tick('christy', 'bkask_202611031830', ['no, some other time please'], { action: 'schedule', reply: '' }))[0]![0]).toBe('book');
    expect((await tick('christy', 'bkask_202611031830', ['make it 7:30 pm'], { action: 'schedule', reply: '' }))[0]![0]).toBe('book');
  });
  it('N116: a new wish that names the same hour is never met with silence', async () => {
    const code = 'bkask_202611031800';
    for (const t of [['6 pm tomorrow'], ['kal 6 baje'], ['after 6'], ['6 ke baad'], ['not before 6'], ['before 6 pm'], ['6 PM not possible'], ['6 on Friday?'], ['शाम 6 बजे नहीं'], ['6 pm', 'actually make it 8 pm'], ['6 pm', 'nahi, kal'], ['ok']]) {
      expect(asksSameTime(code, t, NOW), t.join(' / ')).toBe(false);
    }
    for (const t of [['6 pm'], ['yes 6 pm works'], ['6 baje'], ['Fine, 6 today then'], ['6 pm', 'thanks']]) expect(asksSameTime(code, t, NOW), t.join(' / ')).toBe(true);
    expect((await tick('christy', code, ['6 pm tomorrow'], { action: 'schedule', reply: '' }))[0]!.slice(0, 2)).toEqual(['book', 'at']);
  });
  it('N121: beside the question with its own buttons she names no button', async () => {
    const q = ["Pune is a no for me. Please remove my number from your records."];
    expect(await tick('christy', 'confirm_stop', q, 'Fair enough, Pune does not work for you. To close it out, please tap one of the two buttons: not interested, or stop all calls.'))
      .toEqual([['chat', 'reply', 'Fair enough, Pune does not work for you.', null]]);
    expect(await tick('christy', 'confirm_stop', q, 'Understood. Please tap one of the two buttons.')).toEqual([['finish']]);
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
    for (const q of ['Can we do 7 today instead?', '7 pm is not in the options. 7 possible or not?', 'kal subah call kar sakte ho?']) {
      expect((await tick('christy', null, [q], a))[0]![0], q).toBe('book');
    }
    expect((await say('christy', 'Can we do 7 today?', a, { more: {} })).kind).not.toBe('book');
  });
});
