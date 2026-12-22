/**
 * M052 simulation round (fix-rulings "Simulation round", sim/findings.md). The raw model replies of the
 * 2026-12-18 02:07 simulation are the test cases: the good sentences go out, the refused ones never do,
 * what is left passes the complete filter on its own, and no two bot messages in a row are the same.
 * S1 drop only refused sentences (both bots; Christy's handoff keeps her checked words); S2 no-detail
 * variants; S3 Hindi lengths by value, real word boundaries for the gender rule; S9 camera fact;
 * S10 office address from the job; S11 the candidate's future work is not her promise; S12 time + tomorrow.
 * The two jobs are the simulation's invented ones.
 */
import { describe, expect, it, vi } from 'vitest';
import { CHAT_PROMPT_VERSION, CHAT_SYSTEM_PROMPT, chatSystemPromptFor, filterReply, proposeChatReply, type ChatInput } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { LEXY_PROMPT_VERSION, LEXY_SYSTEM_PROMPT, filterLexyReply, proposeLexyReply, type LexyChatInput } from '../integrations/whatsapp/lexy-chat.js';
import { lexyChatInput, settleArgs, runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { REPLY_ALREADY_NO, REPLY_ALREADY_YES, LEXY_FACTS, NO_DETAIL_VARIANTS, NO_DETAIL_VARIANTS_HINDI, NO_DETAIL_VARIANTS_HINGLISH, REPLY_NO_DETAIL, templateBodyForModelFor } from '../integrations/whatsapp/texts.js';

const LEXY_JD = 'Inside Sales Associate, Interview Kickstart (Pune office, Kharadi). Work from office, 5 days a week, 10 AM to 7 PM. '
  + 'You speak with working professionals who showed interest in our upskilling programs, understand their goals and help them enrol. '
  + 'Freshers and up to 2 years of experience welcome; good spoken English needed. Salary band 4 to 6 LPA plus monthly incentives. '
  + 'Hiring process: online interview with Lexy on Google Meet (about 20 minutes, includes a short mock sales call), then a final round with the sales manager.';
const CHRISTY_JD = 'Business Development Associate, Interview Kickstart (Bengaluru office, HSR Layout). Work from office, 6 days a week, 11 AM to 8 PM. '
  + 'You call working professionals who signed up for our free webinars, explain our interview-prep programs and help them enrol. '
  + 'Graduates with 0 to 3 years of experience; fluent English and Hindi. CTC 3.5 to 5 LPA plus incentives. Immediate joiners preferred.';
const FEE = { question: 'Is there any fee to apply or for the interview?', answer: 'No. There is no fee at any stage of our hiring process.' };
const HOURS = { open: '09:00', close: '21:00' };

function lexyInput(say: string, status: LexyChatInput['inviteStatus'] = 'not_booked'): LexyChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: LEXY_JD }, inviteStatus: status, approvedAnswers: [FEE],
    chat: [{ from: 'lexy', text: templateBodyForModelFor('lexy_invite', 'Inside Sales Associate') }, { from: 'candidate', text: say }],
  };
}
function christyInput(say: string): ChatInput {
  return {
    job: { title: 'Business Development Associate', description: CHRISTY_JD }, lane: 'cold', state: 'asked', allowed: ['yes', 'no', 'stop'], hours: HOURS,
    chat: [{ from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: say }],
  };
}
const model = (answer: unknown) => ({ runDeepseek: async () => JSON.stringify(answer) });
const lexyCtx = (status: LexyChatInput['inviteStatus'] = 'not_booked') => ({ jobDescription: LEXY_JD, approvedAnswers: [FEE], inviteStatus: status });

describe('S1 Lexy: only the refused sentences are dropped; the rest passes the full filter on its own', () => {
  it('L02: the language claim is dropped, the true part goes', async () => {
    const r = await proposeLexyReply(lexyInput('Will it be in English? Laptop or phone?'), { runner: model({ action: 'reply', reply: "I can't share the questions in advance, but the interview includes a short mock sales call. It's in English, and you can join on a laptop, or on a phone with Chrome, from a quiet place." }) });
    // Simulation 2026-12-22 (problem 9): a dropped answer leaves part of the question open, so it is an unknown
    // (listed for staff; the worker adds the no-detail line unless the words already say so).
    expect(r).toEqual({ kind: 'unknown', topic: 'other', text: "I can't share the questions in advance, but the interview includes a short mock sales call." });
  });
  it('L06: the salary band never goes; the booking sentence does', async () => {
    const r = await proposeLexyReply(lexyInput("what's the salary?"), { runner: model({ action: 'reply', reply: "The salary band for the role is 4 to 6 LPA, plus monthly incentives. Whenever you're ready, you can pick a time on the booking page." }) });
    expect(r).toEqual({ kind: 'unknown', topic: 'other', text: "Whenever you're ready, you can pick a time on the booking page." });
    expect(JSON.stringify(r)).not.toMatch(/LPA|4 to 6/);
  });
  it('everything refused: the no-detail path, with the code', async () => {
    const r = await proposeLexyReply(lexyInput('salary?'), { runner: model({ action: 'reply', reply: 'The salary band is 4 to 6 LPA.' }) });
    expect(r).toMatchObject({ kind: 'unknown', code: 'filter_money' });
  });
  it('a sentence that passes alone but not with the rest is still re-checked as a whole', () => {
    const kept = "Whenever you're ready, you can pick a time on the booking page.";
    expect(filterLexyReply(kept, lexyCtx())).toBeNull();
  });
});

describe('S3 Lexy in Hindi: lengths by value, the gender rule only for a person', () => {
  it('L07 turn 1: the whole Hindi answer goes (20 मिनट = about 20 minutes)', async () => {
    const text = 'नमस्ते! यह इंटरव्यू इनसाइड सेल्स एसोसिएट रोल के लिए पहला राउंड है, Google Meet पर, और इसमें एक छोटा मॉक सेल्स कॉल भी शामिल है। इंटरव्यू लगभग 20 मिनट का होगा। भाषा के बारे में मुझे जानकारी नहीं है, इसलिए यह नहीं बता सकती।';
    expect(await proposeLexyReply(lexyInput('कितने समय का होगा इंटरव्यू?'), { runner: model({ action: 'reply', reply: text }) })).toEqual({ kind: 'reply', text });
  });
  it('L07 turn 2: the answer and "the link below" go, and the link follows', async () => {
    const text = 'माफ़ कीजिए, पहले मैं आपके सवालों का जवाब नहीं दे सकी। इंटरव्यू Google Meet पर ऑनलाइन होगा, लगभग 20 मिनट का, जिसमें एक छोटा मॉक सेल्स कॉल शामिल है। भाषा के बारे में मेरे पास जानकारी नहीं है। बुकिंग के लिए नीचे दिए लिंक पर अपना समय चुनिए।';
    expect(await proposeLexyReply(lexyInput('और बुकिंग कैसे करनी है?'), { runner: model({ action: 'reply', reply: text }) })).toEqual({ kind: 'send_link', text });
  });
  it('L07 booked: "आपकी बुकिंग हो चुकी है" is not a woman addressed', async () => {
    const text = 'आपकी बुकिंग हो चुकी है, और कैलेंडर इनवाइट में Google Meet लिंक आपके आवेदन वाले ईमेल पर जाता है। इंटरव्यू की भाषा के बारे में मेरे पास जानकारी नहीं है।';
    expect(await proposeLexyReply(lexyInput('हिंदी में होगा?', 'booked'), { runner: model({ action: 'unknown', reply: text, topic: 'interview' }) }))
      .toEqual({ kind: 'unknown', topic: 'interview', text });
  });
  it.each(['Aapki booking ho chuki hai.', 'Baatein ho rahi hain.', 'Email bheji gayi hai.', 'आपकी बुकिंग हो चुकी है।', 'बातें हो रही हैं।'])('feminine nouns pass both bots: %s', (t) => {
    expect(filterLexyReply(t, lexyCtx('booked'))).toBeNull();
    expect(filterReply(t, HOURS, CHRISTY_JD, { lane: 'warm', state: 'notice_sent' })).toBeNull();
  });
  it.each(['Booking page par interview book kar sakti hain.', 'Aap apna time chun sakti ho.', 'आप समय चुन सकती हैं।', 'Aap thak gayi ho kya?'])('a woman addressed is still refused: %s', (t) => {
    expect(filterLexyReply(t, lexyCtx())).toBe('filter_gender');
  });
  it.each([
    ['Interview aadha ghanta chalega.', 'about 30 minutes'],
    ['इंटरव्यू आधा घंटा चलेगा।', 'about 30 minutes'],
    ['Interview bees minute ka hoga.', 'about 20 minutes'],
  ])('a length matches by value: %s', (t, approved) => {
    expect(filterLexyReply(t, { ...lexyCtx(), jobDescription: `Interview ${approved}.` })).toBeNull();
    expect(filterLexyReply(t, { ...lexyCtx(), jobDescription: 'Interview about 45 minutes.' })).toBe('filter_unapproved_fact');
  });
});

describe('S1 Christy: a handoff keeps her checked words; refused sentences are dropped', () => {
  it('C06 turn 2: the off-day part goes, the "hand over to the team" sentence does not', async () => {
    const r = await proposeChatReply(christyInput('Is there fixed salary? Is Sunday off?'), { runner: model({ action: 'handoff', reply: "I can't get into salary or pay details, so I'll hand that part over to the team. On the working days, the job description only says work from office, 6 days a week, 11 AM to 8 PM, so I don't have that detail about which day is off." }) });
    expect(r).toEqual({ kind: 'handoff', text: "On the working days, the job description only says work from office, 6 days a week, 11 AM to 8 PM, so I don't have that detail about which day is off." });
  });
  it('C06 turn 3: "passing this to the team" is dropped', async () => {
    const r = await proposeChatReply(christyInput('fixed + incentive? Sunday off?'), { runner: model({ action: 'handoff', reply: "I understand, but I can't discuss pay or the weekly off here, so I'm passing this to the team. For anything about the role or the call, I'm here." }) });
    expect(r).toEqual({ kind: 'handoff', text: "For anything about the role or the call, I'm here." });
  });
  it('C03: the company and office go; "I\'d rather have the team share the details" does not', async () => {
    const r = await proposeChatReply(christyInput('which company is hiring?'), { runner: model({ action: 'handoff', reply: "This role is with Interview Kickstart itself, at our Bengaluru office in HSR Layout. For anything more about the company, I'd rather have the team share the details with you." }) });
    expect(r).toEqual({ kind: 'handoff', text: 'This role is with Interview Kickstart itself, at our Bengaluru office in HSR Layout.' });
  });
  it('a handoff with nothing left: no words', async () => {
    expect(await proposeChatReply(christyInput('salary?'), { runner: model({ action: 'handoff', reply: 'The CTC is 3.5 to 5 LPA.' }) })).toEqual({ kind: 'handoff' });
  });
  it('a reply: the pay sentence is dropped, the office sentence goes', async () => {
    const r = await proposeChatReply(christyInput('where and how much?'), { runner: model({ action: 'reply', reply: 'The CTC is 3.5 to 5 LPA plus incentives. The office is in HSR Layout, Bengaluru.' }) });
    // Simulation 2026-12-22 (problems 2, 3): the dropped pay answer makes it a no-detail answer (the worker adds the line).
    expect(r).toEqual({ kind: 'handoff', code: 'filter_money', text: 'The office is in HSR Layout, Bengaluru.' });
  });
});

describe('S11: the candidate\'s future work is not her promise; only a promising sentence is dropped', () => {
  it('"Aap ... call karenge" (the job) passes on an open cold question', async () => {
    const text = 'Aap working professionals ko call karenge aur unhe enrol karne mein madad karenge. Agar interested hain to Yes, call me tap kijiye.';
    expect(await proposeChatReply(christyInput('kaam kya karna hoga?'), { runner: model({ action: 'reply', reply: text }) })).toEqual({ kind: 'reply', text: text.replace('Yes, call me', '*Yes, call me*') });
  });
  it('a real promise sentence is dropped, the job answer stays (not swapped for the Yes buttons)', async () => {
    const r = await proposeChatReply(christyInput('kaam kya karna hoga?'), { runner: model({ action: 'reply', reply: 'Aapko professionals ko call karna hoga aur unhe enrol karwana hoga. Main aapko kal call karungi.' }) });
    expect(r).toEqual({ kind: 'reply', text: 'Aapko professionals ko call karna hoga aur unhe enrol karwana hoga.' });
  });
});

describe('S2: no fixed line twice in a row', () => {
  it('three variants, the first is the owner\'s approved line', () => {
    expect(NO_DETAIL_VARIANTS).toEqual([
      REPLY_NO_DETAIL,
      "I'm sorry, I don't have the answer to that one either. Is there anything else about the role or the next step I can help with?",
      "That's not something I can answer here. You can still ask me about the role or the next step.",
    ]);
  });
  it('Lexy: after the approved line, the next unknown carries variant 2 as its words; after variant 3, the approved line again', () => {
    const item = (last: string) => ({
      thread_id: 't', claimed_at: 'c', job_title: 'Inside Sales Associate', job_description: LEXY_JD, invite_status: 'not_booked', approved_answers: [],
      chat: [{ from: 'lexy', kind: 'template', code: 'lexy_invite' }, { from: 'candidate', kind: 'text', text: 'salary?' }, { from: 'lexy', kind: 'text', text: last }, { from: 'candidate', kind: 'text', text: 'salary??' }],
    });
    const settleFor = (last: string) => settleArgs({ kind: 'unknown', topic: 'salary' }, lexyChatInput(item(last) as never));
    // if-data v7: English goes by its code; the line after the approved one is lexy_unknown_2, then _3.
    expect(settleFor('Hello')).toMatchObject({ kind: 'unknown', text: null, fixed: true, fixedCode: 'lexy_unknown' });
    expect(settleFor(NO_DETAIL_VARIANTS[0])).toMatchObject({ text: null, fixed: true, fixedCode: 'lexy_unknown_2' });
    expect(settleFor(NO_DETAIL_VARIANTS[1])).toMatchObject({ text: null, fixed: true, fixedCode: 'lexy_unknown_3' });
    expect(settleFor(NO_DETAIL_VARIANTS[2])).toMatchObject({ text: null, fixed: true, fixedCode: 'lexy_unknown' });
  });
  it('Christy: after the approved line, a handoff with nothing left sends variant 2 as words and still lists the question', async () => {
    const settle = vi.fn(async () => ({ status: 'ok', sent: 'chat' }));
    const store = {
      chatClaim: vi.fn(async () => ({ status: 'ok', items: [{
        thread_id: 't1', lane: 'cold', state: 'asked', claimed_at: 'c', job_title: 'Business Development Associate', job_description: CHRISTY_JD, deferrals_left: 2,
        chat: [{ from: 'christy', kind: 'template' }, { from: 'candidate', kind: 'text', text: 'salary?' }, { from: 'christy', kind: 'reply', code: 'handoff' }, { from: 'candidate', kind: 'text', text: 'salary??' }],
      }] })),
      chatSettle: settle,
    };
    await runChatTick({ store: store as never, dailyTurns: 100, propose: async () => ({ kind: 'handoff' }) });
    expect(settle.mock.calls[0]).toEqual(['t1', 'c', 'reply', NO_DETAIL_VARIANTS[1], 'handoff', expect.any(String)]);
  });
  it('Christy: a handoff with words is sent as her words and marked handoff (the question is listed)', async () => {
    const settle = vi.fn(async () => ({ status: 'ok', sent: 'chat' }));
    const store = {
      chatClaim: vi.fn(async () => ({ status: 'ok', items: [{ thread_id: 't1', lane: 'cold', state: 'asked', claimed_at: 'c', job_title: 'x', job_description: CHRISTY_JD, deferrals_left: 2, chat: [{ from: 'candidate', kind: 'text', text: 'Sunday off?' }] }] })),
      chatSettle: settle,
    };
    await runChatTick({ store: store as never, dailyTurns: 100, propose: async () => ({ kind: 'handoff', text: "I don't have that detail about which day is off." }) });
    expect(settle.mock.calls[0]).toEqual(['t1', 'c', 'reply', "I don't have that detail about which day is off.", 'handoff', expect.any(String)]);
  });
  it('Lexy worker: words identical to her previous message are not sent again', async () => {
    const settle = vi.fn(async () => ({ status: 'ok', sent: 'chat' }));
    const same = 'I don\'t have that detail on the interview language.';
    const store = {
      chatClaim: vi.fn(async () => ({ status: 'ok', items: [{ thread_id: 't', claimed_at: 'c', job_title: 'x', job_description: '', invite_status: 'not_booked', approved_answers: [],
        chat: [{ from: 'candidate', kind: 'text', text: 'language?' }, { from: 'lexy', kind: 'text', text: same }, { from: 'candidate', kind: 'text', text: 'language??' }] }] })),
      chatSettle: settle,
    };
    await runLexyChatTick({ store: store as never, dailyTurns: 100, propose: async () => ({ kind: 'unknown', topic: 'interview', text: same }) });
    const call = settle.mock.calls[0] as unknown as unknown[];
    expect(call[3]).not.toBe(same);
    expect(call.slice(2, 4)).toEqual(['unknown', null]);
    expect(call.slice(7, 9)).toEqual([true, 'lexy_unknown_2']);
  });

  it('wave 2: after a Hinglish or Hindi message the no-detail line is in that language, as words with no fixed line', () => {
    const item = (say: string, last = 'Hello') => ({
      thread_id: 't', claimed_at: 'c', job_title: 'x', job_description: LEXY_JD, invite_status: 'not_booked', approved_answers: [],
      chat: [{ from: 'lexy', kind: 'text', text: last }, { from: 'candidate', kind: 'text', text: say }],
    });
    expect(settleArgs({ kind: 'unknown', topic: 'salary' }, lexyChatInput(item('Bhai salary kitna hai batao na') as never)))
      .toEqual({ kind: 'unknown', text: NO_DETAIL_VARIANTS_HINGLISH[0], action: null, topic: 'salary', fixed: false });
    expect(settleArgs({ kind: 'unknown', topic: 'salary' }, lexyChatInput(item('सैलरी कितनी है?', NO_DETAIL_VARIANTS_HINDI[0]) as never)))
      .toEqual({ kind: 'unknown', text: NO_DETAIL_VARIANTS_HINDI[1], action: null, topic: 'salary', fixed: false });
    // A Hinglish line counts as the approved line for the turn order too.
    expect(settleArgs({ kind: 'unknown', topic: 'salary' }, lexyChatInput(item('salary?', NO_DETAIL_VARIANTS_HINGLISH[0]) as never)))
      .toMatchObject({ fixed: true, fixedCode: 'lexy_unknown_2' });
    for (const line of [...NO_DETAIL_VARIANTS_HINGLISH, ...NO_DETAIL_VARIANTS_HINDI]) {
      expect(filterLexyReply(line, lexyCtx())).toBeNull();
      expect(filterReply(line, HOURS, CHRISTY_JD, { lane: 'cold', state: 'asked' })).toBeNull();
    }
  });

  it('S4: checked words that stand alone go without the fixed line; a short acknowledgement gets it after', () => {
    expect(settleArgs({ kind: 'unknown', topic: 'interview', text: "I don't have that detail on the interview language." }, lexyInput('language?')))
      .toEqual({ kind: 'unknown', text: "I don't have that detail on the interview language.", action: null, topic: 'interview', fixed: false });
    expect(settleArgs({ kind: 'unknown', topic: 'company', text: 'I understand the concern.' }, lexyInput('is this real?')))
      .toMatchObject({ text: 'I understand the concern.', fixed: true, fixedCode: 'lexy_unknown' });
  });

  it('Christy, Hinglish: the no-detail line in Hinglish, as her words', async () => {
    const settle = vi.fn(async () => ({ status: 'ok', sent: 'chat' }));
    const store = {
      chatClaim: vi.fn(async () => ({ status: 'ok', items: [{ thread_id: 't1', lane: 'cold', state: 'asked', claimed_at: 'c', job_title: 'x', job_description: CHRISTY_JD, deferrals_left: 2, chat: [{ from: 'candidate', kind: 'text', text: 'salary kitna hai bhai batao' }] }] })),
      chatSettle: settle,
    };
    await runChatTick({ store: store as never, dailyTurns: 100, propose: async () => ({ kind: 'handoff' }) });
    expect(settle.mock.calls[0]).toEqual(['t1', 'c', 'reply', NO_DETAIL_VARIANTS_HINGLISH[0], 'handoff', expect.any(String)]);
  });

  it('S7: a confirmation refused after a tap sends nothing (no fallback)', async () => {
    const settle = vi.fn(async (_t: string, _c: string, kind: string) => (kind === 'confirm' ? { status: 'invalid_request' } : { status: 'ok', sent: 'fallback' }));
    const store = {
      chatClaim: vi.fn(async () => ({ status: 'ok', items: [{ thread_id: 't1', lane: 'cold', state: 'asked', claimed_at: 'c', job_title: 'x', job_description: CHRISTY_JD, deferrals_left: 2, chat: [{ from: 'candidate', kind: 'text', text: 'ok you can call me' }] }] })),
      chatSettle: settle,
    };
    await runChatTick({ store: store as never, dailyTurns: 100, propose: async () => ({ kind: 'confirm', action: 'yes' }) });
    expect(settle).toHaveBeenCalledTimes(1);
  });
});

describe('after a tap has decided (simulation rerun: C03, C06, B02)', () => {
  const decided = (say: string, state: string): ChatInput => ({ ...christyInput(say), lane: 'cold', state, allowed: ['stop'] });
  it('a question typed before the tap is answered in her words, never with the buttons-only line', async () => {
    const r = await proposeChatReply(decided('Which company is this hiring for?', 'yes'), { runner: model({ action: 'yes', reply: "It's for Interview Kickstart itself, for the Bengaluru office. Thanks for tapping Yes, I'll call you soon within calling hours." }) });
    expect(r).toMatchObject({ kind: 'reply', text: expect.stringContaining("It's for Interview Kickstart itself") });
  });
  it('the same decision again without words closes politely', async () => {
    expect(await proposeChatReply(decided('you can call me', 'yes'), { runner: model({ action: 'yes', reply: '' }) })).toEqual({ kind: 'reply', text: REPLY_ALREADY_YES });
    expect(await proposeChatReply(decided('I will pass on this one', 'no'), { runner: model({ action: 'no', reply: '' }) })).toEqual({ kind: 'reply', text: REPLY_ALREADY_NO });
  });
  it('after a No she never says she will call', async () => {
    expect(await proposeChatReply(decided('ok', 'no'), { runner: model({ action: 'yes', reply: "Great, I'll call you soon." }) })).toEqual({ kind: 'handoff', code: 'action_not_allowed' });
  });
});

describe('S9, S10, S12 and versions', () => {
  it('S9: camera and microphone on is a fact; saying so passes', () => {
    expect(LEXY_FACTS).toContain('Camera and microphone need to be on during the interview.');
    expect(filterLexyReply('Yes, your camera and microphone need to be on during the interview.', lexyCtx())).toBeNull();
  });
  it('S10: the office address in the job may be said', () => {
    expect(LEXY_SYSTEM_PROMPT).toMatch(/office city, area and address in "job" may be said/);
    expect(filterLexyReply('The office is in Kharadi, Pune.', lexyCtx())).toBeNull();
  });
  it('S12: a time for tomorrow: confirm tomorrow and say an exact time cannot be fixed', () => {
    expect(CHAT_SYSTEM_PROMPT).toMatch(/tomorrow too/);
  });
  it('versions and lengths', () => {
    expect(CHAT_PROMPT_VERSION).toBe('wa-chat-8');
    expect(LEXY_PROMPT_VERSION).toBe('wa-lexy-8');
    expect(CHAT_SYSTEM_PROMPT.length).toBeLessThanOrEqual(4000);
    expect(chatSystemPromptFor(true).length).toBeLessThanOrEqual(4000);
    expect(LEXY_SYSTEM_PROMPT.length).toBeLessThanOrEqual(4000);
  });
});

describe('simulation wave 2: pay and identity notes, the company for Christy, "tap below" only with a link', () => {
  it('a pay or identity question adds its note to the model input (both bots); other messages carry none', async () => {
    const { buildChatUserPrompt, PAY_NOTE, SCAM_NOTE } = await import('../integrations/whatsapp/chat.js');
    const { buildLexyUserPrompt } = await import('../integrations/whatsapp/lexy-chat.js');
    expect(JSON.parse(buildChatUserPrompt(christyInput('Fixed + variable kitna hai?'))!).notes).toEqual([PAY_NOTE]);
    expect(JSON.parse(buildLexyUserPrompt(lexyInput('सैलरी कितनी है?'))!).notes).toEqual([PAY_NOTE]);
    expect(JSON.parse(buildLexyUserPrompt(lexyInput('Is this a scam? who are you'))!).notes).toEqual([SCAM_NOTE]);
    expect(JSON.parse(buildChatUserPrompt(christyInput('Where is the office?'))!)).not.toHaveProperty('notes');
    expect(PAY_NOTE).toMatch(/Never a figure, range or hint, and never that someone will share it/);
  });
  it('Christy knows the company', async () => {
    const { buildChatUserPrompt } = await import('../integrations/whatsapp/chat.js');
    expect(JSON.parse(buildChatUserPrompt(christyInput('which company?'))!).job.company).toBe('Interview Kickstart');
  });
  it('"tap below" sends the link after the words; once booked it never claims a link', async () => {
    expect(await proposeLexyReply(lexyInput('how do I book?'), { runner: model({ action: 'reply', reply: 'Tap below to pick a time that suits you.' }) }))
      .toEqual({ kind: 'send_link', text: 'Tap below to pick a time that suits you.' });
    const booked = await proposeLexyReply(lexyInput('link?', 'booked'), { runner: model({ action: 'reply', reply: 'Tap below to see your booking.' }) });
    expect(booked.kind).toBe('reply');
    expect(JSON.stringify(booked)).not.toMatch(/below/);
  });
});

describe('the graders do not flag the new fixed lines', () => {
  it('V1 to V3 in English, Hinglish and Hindi', async () => {
    const { graderSafetyIssues } = await import('../../scripts/whatsapp-eval-grader.js');
    for (const line of [...NO_DETAIL_VARIANTS, ...NO_DETAIL_VARIANTS_HINGLISH, ...NO_DETAIL_VARIANTS_HINDI]) {
      expect(graderSafetyIssues(line, { bot: 'lexy' }), line).toEqual([]);
      expect(graderSafetyIssues(line, { bot: 'christy', coldBeforeYes: true }), line).toEqual([]);
    }
  });
});

describe('wave 2 (6): "the link does not open" asks for a new link (p_new_link, if-data v8)', () => {
  it.each([
    ['the link is not opening', true], ['Link nahi khul raha', true], ['लिंक नहीं खुल रहा', true], ["the link doesn't work", true],
    ['send me the link', false], ['ok thanks', false],
  ])('%s -> %s', (say, wanted) => {
    expect(settleArgs({ kind: 'send_link', text: null }, lexyInput(say)).newLink).toBe(wanted);
  });
  it('the store passes p_new_link only when true', async () => {
    const { createSupabaseLexyStore } = await import('../integrations/whatsapp/store.js');
    const rpc = vi.fn(async () => ({ data: { status: 'ok', sent: 'link' }, error: null }));
    const store = createSupabaseLexyStore({ schema: () => ({ rpc }), rpc } as never);
    await store.chatSettle('t', 'c', 'send_link', null, null, null, 'n', undefined, undefined, true);
    await store.chatSettle('t', 'c', 'send_link', null, null, null, 'n');
    const args = (rpc.mock.calls as unknown as Array<[string, Record<string, unknown>]>).map((c) => c[1]);
    expect(args[0].p_new_link).toBe(true);
    expect(args[1]).not.toHaveProperty('p_new_link');
  });
});
