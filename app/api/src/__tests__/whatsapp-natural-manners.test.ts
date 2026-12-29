/**
 * M066 release C "Natural chat: manners" (rulings N8, N47, N48, N50, N51), both bots: chat_rule and can_do, the AI
 * line, repeats, the no-detail lines T14 and T15, and the Hinglish texts. The model is scripted; all data is invented.
 * The database part (the switch, the language of a chat) is whatsapp-natural-hinglish.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { proposeChatReply, sentencesOf, type ChatInput } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { knowledgeWithPagesReader } from '../integrations/whatsapp/knowledge.js';
import { proposeLexyReply, type LexyChatInput } from '../integrations/whatsapp/lexy-chat.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { CHAT_RULE, chatVoiceOf, christyCanDo, lexyCanDo, LEXY_NOTES_FIRST, mayAskWhoSheIs, naturalNoDetail, repeatedAnswer, saysSheIsAi, STAFF_FACTS_RULE, unansweredOf, withoutAiLine, type NoDetailTurn } from '../integrations/whatsapp/natural-manners.js';
import { BOOK_LIST_BODIES, panelText, renderReply } from '../integrations/whatsapp/render.js';
import { NATURAL_DRAFT_TEXTS, HINGLISH_TEXT_CODES, NATURAL_WHICH_ROLE_HI } from '../integrations/whatsapp/texts-natural-draft.js';
import { NATURAL_TEXT_CODES } from '../integrations/whatsapp/texts-natural.js';
import { classifyInbound } from '../integrations/whatsapp/classify.js';
import { AI_QUESTIONS } from './fixtures/whatsapp-ai-phrases.js';
import { LEXY_REPLY_AI_DISCLOSURE, NO_DETAIL_VARIANTS, REPLY_AI_DISCLOSURE, saidAgain } from '../integrations/whatsapp/texts.js';

type Bot = 'christy' | 'lexy';
const BOTS: readonly Bot[] = ['christy', 'lexy'];
const JOB = 'Inside Sales Associate in our Bengaluru office. You will call people who asked about our courses.';
const NOW = '2026-11-03T06:00:00.000Z';

interface T { natural?: boolean; ask?: string | string[]; last?: string; job?: string; christy?: Partial<ChatInput>; lexy?: Partial<LexyChatInput> }
async function propose(bot: Bot, answer: unknown, t: T = {}) {
  const prompts: Array<{ prompt: string; system: string }> = [];
  let version = '';
  const deps = {
    runner: { runDeepseek: async (prompt: string, o?: { system?: string }) => { prompts.push({ prompt, system: o?.system ?? '' }); return JSON.stringify(typeof answer === 'string' ? { action: 'reply', reply: answer } : answer); } },
    trace: (x: { promptVersion: string }) => { version = x.promptVersion; },
  } as never;
  const chat = [{ from: bot, text: t.last ?? 'Hi {name}, thanks for applying.' }, ...[t.ask ?? 'Tell me about the job?'].flat().map((text) => ({ from: 'candidate', text }))];
  const job = { title: 'Sales Associate', description: t.job ?? JOB };
  const on = t.natural ?? true;
  const result = bot === 'christy'
    ? await proposeChatReply({ job, lane: 'warm', state: 'notice_sent', allowed: ['no', 'stop', 'tomorrow'], hours: { open: '09:00', close: '21:00' }, chat, ...(on ? { natural: { timeOpen: false } } : {}), ...t.christy } as never, deps)
    : await proposeLexyReply({ job, inviteStatus: 'not_booked', approvedAnswers: [], chat, ...(on ? { natural: true } : {}), ...t.lexy } as never, deps);
  return { result: result as { kind: string; text?: string | null; code?: string }, prompts, version, json: prompts[0] === undefined ? {} : JSON.parse(prompts[0].prompt) as Record<string, unknown> };
}

describe('N48: chat_rule and can_do', () => {
  it.each(BOTS)('%s: four keys of the user message (N143, H6: what each button does) and the suffix -n5; the system prompt is the same', async (bot) => {
    const off = await propose(bot, 'We teach.', { natural: false });
    const on = await propose(bot, 'We teach.');
    expect(on.json).toMatchObject({ chat_rule: CHAT_RULE, staff_facts: STAFF_FACTS_RULE });
    expect(on.version).toBe(`${off.version}-n5`);
    expect(on.prompts[0]!.system).toBe(off.prompts[0]!.system);
    const { chat_rule: _r, staff_facts: _f, can_do, buttons_do, ...rest } = on.json;
    expect(Object.keys(buttons_do as object)).toEqual(on.json.buttons);
    expect(Array.isArray(can_do)).toBe(true);
    // Everything else is what it was, in the same order.
    expect(JSON.stringify(rest)).toBe(off.prompts[0]!.prompt);
    expect(off.prompts[0]!.prompt).not.toMatch(/staff_facts|chat_rule|can_do|buttons_do/);
    expect(off.version).not.toContain('-n5');
  });
  it('lexy, like Christy: a note of the team wins over a page, said on natural turns with notes only', async () => {
    const knowledge = { items: [{ id: '00000000-0000-4000-8000-000000000101', heading: 'other', question: null, text: 'The first training lasts 4 weeks.' }], answers: [], payText: null, website: null };
    const on = await propose('lexy', 'We teach.', { lexy: { knowledge } } as never);
    expect(on.json.staff_facts).toBe(STAFF_FACTS_RULE + LEXY_NOTES_FIRST);
    expect(LEXY_NOTES_FIRST).toMatch(/wins over rule 3, over "job" and over "pages", but not over "facts"/);
    const off = await propose('lexy', 'We teach.', { natural: false, lexy: { knowledge } } as never);
    expect(off.prompts[0]!.prompt).not.toContain('wins over rule 3');
  });
  it('can_do names only what is possible at this moment', () => {
    const all = { role: true, state: 'notice_sent', book: true, booked: false, tap: true, askYes: false };
    expect(christyCanDo(all)).toEqual(['tell them more about the role', 'set a time for the call', 'call them now']);
    expect(christyCanDo({ ...all, booked: true, tap: false })).toEqual(['tell them more about the role', 'change the time of their call']);
    for (const state of ['call_done', 'call_ended', 'call_held', 'no', 'opted_out', 'closed']) expect(christyCanDo({ ...all, state, askYes: true })).toEqual(['tell them more about the role']);
    expect(christyCanDo({ role: false, state: 'asked', book: false, booked: false, tap: false, askYes: true })).toEqual(['call them about the role, if they say yes']);
    // N80: our team set the time of the call: she does not offer to change or set one.
    for (const booked of [false, true]) expect(christyCanDo({ ...all, booked, teamCall: true })).toEqual(['tell them more about the role', 'call them now']);
    expect(lexyCanDo({ role: true, status: 'not_booked', noLink: true })).toEqual(['tell them more about the role', 'explain how the interview works']);
    expect(lexyCanDo({ role: true, status: 'not_booked' })).toEqual(['tell them more about the role', 'explain how the interview works', 'send the booking page link']);
    expect(lexyCanDo({ role: false, status: 'booked' })).toEqual(['explain how the interview works', 'explain how to move or cancel the booking']);
    expect(lexyCanDo({ role: false, status: 'interviewed' })).toEqual([]);
  });
});

describe('N80: what the claim and the settings tell her', () => {
  const canDoOf = async (bot: Bot, more: Record<string, unknown>, deps: Record<string, unknown> = {}) => {
    const s = await tick(bot, 'We teach.', [['candidate', 'Tell me about the job?']], { more, deps });
    void s;
    return (JSON.parse(lastPrompt) as { can_do?: string[] }).can_do;
  };
  it('Christy: a call that our team booked; the actions stay as they are', async () => {
    const book = { bookEnabled: true };
    expect(await canDoOf('christy', {}, book)).toContain('set a time for the call');
    expect(await canDoOf('christy', { team_call: true }, book)).toEqual(['tell them more about the role']);
    expect((JSON.parse(lastPrompt) as { actions: string[] }).actions).toContain('schedule');
  });
  it('Lexy: no link while the booking page is closed; without natural chat nobody asks', async () => {
    let asked = 0;
    const page = (open: boolean) => ({ canSendLink: () => { asked += 1; return open; } });
    expect(await canDoOf('lexy', {}, page(true))).toContain('send the booking page link');
    expect(await canDoOf('lexy', {}, page(false))).toEqual(['tell them more about the role', 'explain how the interview works']);
    expect(await canDoOf('lexy', {})).toContain('send the booking page link');
    expect(asked).toBe(2);
    expect(await canDoOf('lexy', { natural: false }, page(false))).toBeUndefined();
    expect(asked).toBe(2);
  });
  it('"tomorrow" right after her Hinglish "tomorrow" line is not asked again', async () => {
    for (const voice of ['en', 'hi']) {
      const said = renderReply('tomorrow', null, null, { voice } as never)!.body;
      const chat = [{ from: 'candidate', text: 'kal call karna' }, { from: 'christy', text: said }, { from: 'candidate', text: 'haan kal theek hai' }];
      expect([voice, (await propose('christy', { action: 'tomorrow', reply: '' }, { christy: { chat, state: 'deferred' } as never })).result.kind]).toEqual([voice, 'reply']);
    }
  });
});

describe('N48: nobody asked, so she does not say she is an AI', () => {
  it.each([
    ["Hi! I'm Christy, an AI assistant. The role is in Bengaluru.", "Hi! I'm Christy. The role is in Bengaluru."],
    ["I'm an AI assistant at Interview Kickstart. The role is in Bengaluru.", 'The role is in Bengaluru.'],
    ["I'm Lexy, an AI interviewer at Interview Kickstart, and the interview is online.", "I'm Lexy from Interview Kickstart and the interview is online."],
    ['As an AI assistant, I can only share what the job details say.', 'I can only share what the job details say.'],
    ["I'm an AI, so I can't open files here.", "I can't open files here."],
    ['You are chatting with an automated assistant. The office is in Bengaluru.', 'The office is in Bengaluru.'],
    ['Main ek AI assistant hoon. Role Bengaluru mein hai.', 'Role Bengaluru mein hai.'],
    ['मैं एक AI असिस्टेंट हूँ। रोल बेंगलुरु में है।', 'रोल बेंगलुरु में है।'],
    ['This is an automated message. The role is in sales.', 'The role is in sales.'],
    ["Being an AI, I don't have that detail.", "I don't have that detail."],
    ["Since I'm an AI assistant, I can't open files.", "I can't open files."],
    ["I'm Christy (an AI assistant). How can I help?", "I'm Christy. How can I help?"],
  ])('%s', (text, want) => { expect(withoutAiLine(text, sentencesOf)).toBe(want); });
  it('nothing left: null', () => {
    for (const t of ["I'm an AI assistant.", 'Main AI hoon.', "Hi, I'm Christy, an AI assistant."]) expect([t, withoutAiLine(t, sentencesOf)]).toEqual([t, t.includes('Christy') ? "Hi, I'm Christy." : null]);
  });
  it.each([
    'This is an AI engineer role.', 'We build AI products for schools.', 'You will work with an AI agent team.', 'The interview is taken by an AI interviewer.', 'Our course covers AI and machine learning.',
    'You are a good fit for AI projects.', 'I am happy to tell you about our AI course.', 'It is an AI company.', 'The bot team is in Pune.', 'We help engineers learn AI.',
  ])('about the work, kept: %s', (text) => { expect(withoutAiLine(text, sentencesOf)).toBe(text); });
  it.each([
    'This is an AI and data role in Bengaluru.', 'It is an AI and machine learning company.', 'This is a bot development role in Pune.', 'It is a virtual assistant opening, full time.',
    "I'm Christy and you will sell our AI assistant to schools.", "I'm Christy calling about our AI assistant.", 'Main AI interviewer hoon, interview Google Meet par hoga, link se.', "I'm an AI assistant: the job is in Bengaluru, near the metro.",
  ])('N78, about the job, or the answer itself, kept: %s', (text) => { expect(withoutAiLine(text, sentencesOf)).toBe(text); });
  it('N78: "this is" with nothing but our name after it is still her own line', () => {
    for (const t of ['This is an AI assistant.', 'This is an AI assistant from Interview Kickstart.', 'This is Lexy, an AI interviewer, for the role.']) expect([t, saysSheIsAi(t)]).toEqual([t, true]);
    expect(withoutAiLine('This is an AI assistant from Interview Kickstart. The job is in Pune.', sentencesOf)).toBe('The job is in Pune.');
    expect(withoutAiLine("I'm an AI assistant helping the hiring team at Interview Kickstart today. The job is in Pune.", sentencesOf)).toBe('The job is in Pune.');
  });
  it.each(BOTS)('%s: the line goes, the answer stays; when nothing is left it is the no-detail line, never silence', async (bot) => {
    const t = { ask: 'Where is the job?' };
    expect((await propose(bot, "I'm an AI assistant. The job is in Bengaluru.", t)).result).toMatchObject({ kind: 'reply', text: 'The job is in Bengaluru.' });
    expect((await propose(bot, "I'm an AI assistant.", t)).result).toMatchObject({ kind: bot === 'christy' ? 'handoff' : 'unknown', code: 'ai_line_only' });
    // Without natural chat: as today.
    expect((await propose(bot, "I'm an AI assistant. The job is in Bengaluru.", { ...t, natural: false })).result.text).toContain('AI assistant');
  });
});

describe('N48: asked, she says so plainly', () => {
  const line = (bot: Bot) => (bot === 'christy' ? REPLY_AI_DISCLOSURE : LEXY_REPLY_AI_DISCLOSURE);
  const ASKS = ['Are you a bot?', 'are you human', 'Is this a real person?', 'kya aap robot ho?', 'Am I talking to an AI?', 'क्या आप रोबोट हैं?'];
  it.each(BOTS)('%s: whatever the model says, in every form of the question', async (bot) => {
    for (const ask of ASKS) for (const reply of ['I am Christy from the hiring team.', 'Yes, I am a real person.', "I'm here to help with the role.", '']) {
      const { result } = await propose(bot, reply === '' ? { action: 'unknown', reply: '', topic: 'other' } : reply, { ask });
      expect([ask, reply, saysSheIsAi(result.text ?? '')]).toEqual([ask, reply, true]);
      expect(result.text).not.toMatch(/real person/);
    }
  });
  it.each(BOTS)('%s: her own plain words go as they are', async (bot) => {
    const text = "Yes, I'm an AI assistant from Interview Kickstart.";
    expect((await propose(bot, text, { ask: 'Are you a bot?' })).result).toMatchObject({ kind: 'reply', text });
  });
  it.each(BOTS)('%s: the question may be in an earlier message she has not answered; the other question is answered too', async (bot) => {
    const { result } = await propose(bot, 'The job is in Bengaluru.', { ask: ['Are you a bot?', 'Where is the job?'] });
    expect(result.text).toBe(`${line(bot)} The job is in Bengaluru.`);
  });
  it.each(BOTS)('%s: a question that was answered already is not answered again', async (bot) => {
    const chat = [{ from: 'candidate', text: 'Are you a bot?' }, { from: bot, text: line(bot) }, { from: 'candidate', text: 'Where is the job?' }];
    expect((await propose(bot, 'The job is in Bengaluru.', { [bot]: { chat } })).result.text).toBe('The job is in Bengaluru.');
  });
  it.each(BOTS)('%s, N73: an answer that starts with an answer word, or to any form of the question, is not cut', async (bot) => {
    for (const [ask, reply] of [
      ['is this an auto reply?', 'Haan, main AI assistant hoon.'], ['is this system generated?', "Yes, I'm an AI assistant."], ['are you an assistant?', "Yes, I'm an AI assistant."],
      ['is it a program or what', 'Yes, I am an AI assistant.'], ['क्या आप कंप्यूटर हैं?', 'हाँ, मैं एक AI असिस्टेंट हूँ।'], ['Will HR take the interview?', 'No, I am an AI interviewer and I take it on Google Meet.'],
    ] as const) {
      const { result } = await propose(bot, reply, { ask });
      expect([ask, result.code ?? '', saysSheIsAi(result.text ?? '')]).toEqual([ask, '', true]);
    }
  });
  it('N73: every form of the question, and the wider words, take nothing out', () => {
    expect(AI_QUESTIONS.filter((q) => !mayAskWhoSheIs([q]))).toEqual([]);
    for (const t of ['auto-generated?', 'is this automation', 'artificial intelligence?', 'are you a live agent', 'are you a recording', 'kya tum sach me ho', 'क्या यह ऑटोमेटिक है?', 'aap ho kya', 'who r u', 'आप सच में हो?']) expect([t, mayAskWhoSheIs([t])]).toEqual([t, true]);
    for (const t of ['Where is the office?', 'What will I do all day?', 'kitni salary hai', 'ok thanks', 'kal call karo', 'Tell me about the job?']) expect([t, mayAskWhoSheIs([t])]).toEqual([t, false]);
  });
  it('a question that may be about her takes nothing out', () => {
    for (const t of ['who is this?', 'kaun?', 'Who will take the interview?', 'Is the interview with a person?', 'aap kaun ho', 'आप कौन हैं?']) expect([t, mayAskWhoSheIs([t])]).toEqual([t, true]);
    expect(mayAskWhoSheIs(['Where is the office?', 'ok thanks'])).toBe(false);
    expect(unansweredOf([{ from: 'candidate', text: 'a' }, { from: 'team', text: 'b' }, { from: 'candidate', text: 'c' }, { from: 'candidate', text: 'd' }])).toEqual(['d', 'c']);
  });
});

let lastPrompt = '';
async function tick(bot: Bot, answer: string | Record<string, unknown>, history: Array<[string, string]>, o: { natural?: boolean; more?: Record<string, unknown>; deps?: Record<string, unknown> } = {}) {
  const settled: unknown[][] = [];
  const deps = {
    store: {
      chatClaim: async () => ({ status: 'ok', items: [{
        thread_id: 'thread', invite_id: 'invite', lane: 'warm', state: 'notice_sent', invite_status: 'not_booked', claimed_at: NOW, job_title: 'Sales Associate', job_description: JOB,
        deferrals_left: 1, approved_answers: [], chat: history.map(([from, text]) => ({ from, kind: 'text', text })), ...(o.natural === false ? {} : { natural: true, mid_sha: null, time_open: false }), ...o.more,
      }] }),
      chatSettle: async (...a: unknown[]) => { settled.push(a.slice(2)); return { status: 'ok', sent: 'chat' }; },
      chatSettleAgain: async () => { settled.push(['again']); return { status: 'ok', sent: 'slot' }; },
      bookStatus: async () => ({ offerable: true, booked: false }),
    },
    dailyTurns: 100, clock: () => new Date(NOW), log: () => undefined, knowledgeFor: knowledgeWithPagesReader(async () => undefined, async () => ({ status: 'ok', enabled: false, pages: [] }), () => undefined),
    chatDeps: { runner: { runDeepseek: async (prompt: string) => { lastPrompt = prompt; return JSON.stringify(typeof answer === 'string' ? { action: 'reply', reply: answer } : answer); } } },
    ...o.deps,
  };
  await (bot === 'christy' ? runChatTick(deps as never) : runLexyChatTick(deps as never));
  return JSON.stringify(settled);
}

describe('N48: the same answer again', () => {
  const said = 'The job is in Bengaluru.';
  it.each(BOTS)('%s: goes after "As I mentioned:", and staff see the question', async (bot) => {
    const h: Array<[string, string]> = [['candidate', 'Where is the job?'], [bot, said], ['candidate', 'where exactly is it?']];
    const on = await tick(bot, said, h);
    expect(on).toContain(`As I mentioned: ${said}`);
    expect(on).toMatch(/handoff|unknown/);
    const off = await tick(bot, said, h, { natural: false });
    expect(off).not.toContain('As I mentioned');
    expect(off).toContain(bot === 'christy' ? NO_DETAIL_VARIANTS[1] : 'lexy_unknown_2');
  });
  it('in the words of their language, once, and never for a "no detail" line', () => {
    expect(repeatedAnswer(said, 'hinglish', true, true)).toBe(`Jaisa maine bataya: ${said}`);
    expect(repeatedAnswer(`As I mentioned: ${said}`, 'en', true, false)).toBe(`As I mentioned: ${said}`);
    expect(repeatedAnswer("I don't have that detail here.", 'en', true, false)).toBeNull();
    expect(repeatedAnswer(said, 'en', true, false)).toBe(`As I mentioned: ${said}`);
  });
  it('N77: the Hindi leads only with the Hinglish switch; without it the answer goes on its own', async () => {
    for (const language of ['hinglish', 'hi'] as const) {
      expect(repeatedAnswer(said, language, true, false)).toBe(said);
      expect(repeatedAnswer(said, language, true, true)).toBe(saidAgain(said, language));
    }
    for (const bot of BOTS) for (const hinglish of [false, true]) for (const ask of ['job kahan hai batao?', 'काम कहाँ है?']) {
      const s = await tick(bot, said, [['candidate', 'kahan?'], [bot, said], ['candidate', ask]], { more: { hinglish } });
      expect([bot, hinglish, ask, s.includes(said), /Jaisa maine|जैसा मैंने/.test(s)]).toEqual([bot, hinglish, ask, true, hinglish]);
    }
  });
  it('N79: one lead, none when nothing was asked, and "I am an AI" is never swapped for a no-detail line', async () => {
    for (const own of ['As I mentioned, the job is in Bengaluru.', 'As I said: the job is in Bengaluru.', 'As I already mentioned the job is in Bengaluru.', 'Jaisa ki maine bataya, job Bengaluru mein hai.', 'जैसा कि मैंने बताया, काम बेंगलुरु में है।']) {
      expect(repeatedAnswer(own, 'en', true, true)).toBe(own);
    }
    expect(repeatedAnswer('As I understand it, the job is in Bengaluru.', 'en', true, false)).toBe('As I mentioned: As I understand it, the job is in Bengaluru.');
    for (const own of ["You're welcome!", "I'm glad that helped. Good luck with your application and have a very nice day.", 'Would you like me to tell you more about the role?']) {
      expect(repeatedAnswer(own, 'en', false, true)).toBe(own);
    }
    for (const bot of BOTS) {
      const line = bot === 'christy' ? REPLY_AI_DISCLOSURE : LEXY_REPLY_AI_DISCLOSURE;
      const both = `${line} I don't have that detail here.`;
      const s = await tick(bot, "I don't have that detail here.", [['candidate', 'Are you a bot?'], [bot, both], ['candidate', 'Are you a bot?'], ['candidate', 'What is the salary?']]);
      expect([bot, s.includes(line)]).toEqual([bot, true]);
    }
  });
});

describe('N48, N51, N105: T14 and T15', () => {
  const turn: NoDetailTurn = { last: null, language: 'en', hinglish: false, canBook: true, job: JOB, asked: ['What is the growth plan?'] };
  const V1 = NO_DETAIL_VARIANTS[0]!;
  const again: Array<[string, string]> = [['candidate', 'Growth plan?'], ['bot', V1], ['candidate', 'What is the growth plan?']];
  const hist = (bot: Bot) => again.map(([f, t]) => [f === 'bot' ? bot : f, t] as [string, string]);
  it('N105: a natural turn of both bots sends them, and staff get the question; no second no-detail line', async () => {
    for (const bot of BOTS) {
      const s = await tick(bot, V1, hist(bot));
      expect([bot, s]).toEqual([bot, expect.stringContaining("That one I don't know either. You can ask me about the work or the location.")]);
      expect([bot, /handoff|unknown/.test(s)]).toEqual([bot, true]);
      const own = await tick(bot, { action: bot === 'christy' ? 'handoff' : 'unknown', reply: "That one I don't know either.", topic: 'other' }, hist(bot));
      expect([bot, own.match(/know either/g)?.length, own.includes("don't have that detail")]).toEqual([bot, 1, false]);
    }
  });
  it('N105: natural chat off, and Hinglish while its switch is off: today\'s lines', async () => {
    for (const bot of BOTS) {
      const off = await tick(bot, V1, hist(bot), { natural: false });
      expect([bot, off]).toEqual([bot, expect.stringContaining(bot === 'christy' ? NO_DETAIL_VARIANTS[1]! : 'lexy_unknown_2')]);
      for (const t of NATURAL_DRAFT_TEXTS) expect(off).not.toContain(t);
      const h: Array<[string, string]> = [['candidate', 'growth plan kya hai?'], [bot, V1], ['candidate', 'growth plan kya hai bhai?']];
      const plain = await tick(bot, V1, h, { more: { hinglish: false } });
      for (const t of NATURAL_DRAFT_TEXTS) expect(plain).not.toContain(t);
      expect([bot, await tick(bot, V1, h, { more: { hinglish: true } })]).toEqual([bot, expect.stringContaining('Yeh bhi mujhe nahi pata.')]);
    }
  });
  it('N105, N80: our team set the time of the call: she does not offer to set one', async () => {
    const say = (more: Record<string, unknown>) => tick('christy', { action: 'handoff', topic: 'other' }, [['candidate', 'What is the growth plan?']], { more, deps: { bookEnabled: true } });
    expect(await say({})).toContain('or set a time for the call.');
    expect(await say({ team_call: true })).toContain("I don't have that detail here. I can tell you more about the role.");
    expect(await say({ team_call: true })).not.toContain('set a time');
  });
  it('the first time what she can do now, the second time what they have not just asked', () => {
    const say = (t: Partial<NoDetailTurn>) => naturalNoDetail({ ...turn, ...t });
    const first = say({})!;
    expect(first).toBe("I don't have that detail here. I can tell you more about the role or set a time for the call.");
    expect(say({ canBook: false })).toBe("I don't have that detail here. I can tell you more about the role.");
    expect(say({ job: '' })).toBe("I don't have that detail here.");
    expect(say({ job: '', canBook: true })).toBe("I don't have that detail here.");
    expect(say({ last: first })).toBe("That one I don't know either. You can ask me about the work or the location.");
    expect(say({ last: first, asked: ['Where is the office?'] })).toBe("That one I don't know either. You can ask me about the work.");
    expect(say({ last: first, asked: ['what is the work?', 'kahan hai?'] })).toBe("That one I don't know either. You can ask me anything else about the role.");
    expect(say({ last: first, job: '' })).toBe("That one I don't know either. You can ask me anything else about the role.");
    // N80: MS Office and remote customers are no place.
    for (const job of ['Sales role. Must know MS Office and Excel, and work with leads all day long.', 'You will work with remote customers on calls for our courses, full time.', 'Back office executive who keeps the lists of our courses in order.']) expect([job, say({ last: first, job })]).toEqual([job, "That one I don't know either. You can ask me about the work."]);
    for (const job of ['This is a remote role. You call people about our courses all day.', 'Our office is in Pune. You call people about our courses all day.']) expect([job, say({ last: first, job })]).toEqual([job, "That one I don't know either. You can ask me about the work or the location."]);
    // Never the same line twice.
    expect(say({ last: say({ last: first }) })).toBe(first);
    expect(say({ language: 'hinglish', hinglish: true })).toBe('Yeh detail mere paas nahi hai. Main role ke baare mein aur bata sakti hoon, ya call ka time set kar sakti hoon.');
    expect(say({ language: 'hinglish' })).toBeNull();
    expect(say({ language: 'hi', hinglish: true })).toBeNull();
  });
});

describe('N8, N50: the Hinglish texts', () => {
  const SLOT = '202611041530';
  const CODES = ['fallback', 'fallback_buttons', 'handoff', 'yes_in_hours', 'yes_soon', 'yes_out_of_hours', 'tomorrow', 'no_more_deferrals', 'not_interested', 'stop', 'late_yes', 'confirm_no', 'confirm_yes', 'confirm_tomorrow', 'confirm_stop',
    'tap_calling', 'tap_soon', 'tap_out_of_hours', 'tap_tomorrow', 'tap_booked', 'tap_closed', 'tap_missed', 'tap_lapsed', ...Object.keys(NATURAL_TEXT_CODES), 'nat_fb_b', 'nat_call', 'nat_now', `bkask_${SLOT}`, `bkok_${SLOT}`, `bkmoved_${SLOT}`, `bkhave_${SLOT}`, `bktaken_${SLOT}`, 'bknone', 'bkcancelled',
    'lexy_fallback', 'lexy_link', 'lexy_booked', 'lexy_confirm_no', 'lexy_confirm_stop', 'lexy_not_interested'];
  const ctx = { firstName: 'Asha', jobTitle: 'Sales Associate' } as never as object;
  const words = (code: string, voice: string | null) => renderReply(code, null, code === 'nat_role' ? 'You have more than one application with us. Which one is this about?\n1. Sales Associate\n2. Support Lead' : /^(?:chat|staff)/.test(code) ? 'x' : null, { ...ctx, voice } as never);
  it('natural chat alone sends no Hinglish: `en` and no voice are the words of release A', () => {
    const hi = new Set(NATURAL_DRAFT_TEXTS.map((t) => t.replace(/\{.*$/, '')));
    for (const code of CODES) for (const voice of ['en', null]) {
      const body = words(code, voice)?.body ?? '';
      for (const t of hi) if (t.length > 12) expect([code, body.includes(t)]).toEqual([code, false]);
    }
  });
  it('voice `hi`: the same buttons, the same day and time, no English left in the body', () => {
    let n = 0;
    for (const code of CODES) {
      const en = words(code, 'en');
      const hi = words(code, 'hi');
      expect([code, hi === null]).toEqual([code, en === null]);
      if (en === null || hi === null) continue;
      const { body: a, ...restEn } = en;
      const { body: b, ...restHi } = hi;
      expect([code, restHi]).toEqual([code, restEn]);
      if (a === b) continue;
      n += 1;
      expect(b).not.toMatch(/\{|\}|\b(?:the|your|you|will|call you|what|which)\b(?! me)/i);
      if (code.includes(SLOT)) for (const w of ['Wed 4 Nov', '3:30 PM']) expect([code, b.includes(w)]).toEqual([code, true]);
    }
    expect(n).toBeGreaterThan(35);
  });
  it('N71: no Hinglish line promises more than its English line', () => {
    const line = (code: string) => words(code, 'hi')!.body;
    expect(line('tap_calling')).toBe('Abhi call kar rahi hoon. Aapka phone do-teen minute mein bajna chahiye.');
    expect(line('tap_lapsed')).toMatch(/main phir koshish karungi\.$/);
    expect(line(`bkmoved_${SLOT}`)).toMatch(/aas-paas book hai\./);
    // "abhi" (not yet) would announce news that nobody promised.
    expect(line('nat_done')).not.toContain('abhi');
    // A call, a ring or a reply that surely comes is said only where the English says "I'll call you".
    for (const code of CODES) {
      const hi = words(code, 'hi')?.body ?? '';
      expect([code, /bajega|zaroor|pakka|guarantee/i.test(hi)]).toEqual([code, false]);
      if (/call karungi/.test(hi)) expect([code, /I'll call you|Otherwise I'll call/.test(words(code, 'en')!.body)]).toEqual([code, true]);
    }
  });
  it('every Hinglish text belongs to a code that exists, and the list texts are complete', () => {
    for (const key of Object.keys(HINGLISH_TEXT_CODES)) {
      const exists = CODES.some((c) => c === key || c.startsWith(`${key}_`)) || Object.keys(BOOK_LIST_BODIES).some((k) => key === k || key === `bklist${k}`);
      expect([key, exists]).toEqual([key, true]);
    }
  });
  it('N50: the "not interested" question is a positive one; Lexy\'s own questions stay English', () => {
    expect(words('confirm_no', 'hi')?.body).toBe('Kya main is role ki application close kar dun?');
    for (const code of ['lexy_confirm_no', 'lexy_confirm_stop']) expect(words(code, 'hi')).toEqual(words(code, 'en'));
  });
  it('"which one": the first line only; the panel shows the words that were sent', () => {
    const text = 'You have more than one application with us. Which one is this about?\n1. Sales Associate\n2. Support Lead';
    expect(words('nat_role', 'hi')?.body).toBe(`${NATURAL_WHICH_ROLE_HI}\n1. Sales Associate\n2. Support Lead`);
    expect(panelText('reply', 'nat_role', text, null, null, null, { voice: 'hi' })).toBe(words('nat_role', 'hi')?.body);
    expect(panelText('reply', 'nat_role', text, null, null, null, { voice: 'en' })).toBe(text);
  });
  it('W16: the contact line after the two old fallbacks is Hinglish too', () => {
    expect(renderReply('fallback', 'hr@example.test', null, { voice: 'hi' } as never)?.body).toMatch(/Kisi aur baat ke liye yahan likhiye: hr@example\.test$/);
  });
  it('W21: ASCII, no dash, no pay figure', () => {
    for (const t of NATURAL_DRAFT_TEXTS) expect([t, /^[\x20-\x7e]+$/.test(t) && !/ - |\bAI\b|lakh|LPA|Rs/.test(t)]).toEqual([t, true]);
  });
  it('N75: the question has no "band": those words are a STOP, here as everywhere', () => {
    expect(words('confirm_no', 'hi')!.body).not.toMatch(/\bband\b/i);
    for (const t of ['band kar do', 'band karo', 'Band kar do.', 'बंद कर दो']) expect([t, classifyInbound(t)]).toEqual([t, 'stop']);
    for (const t of ['close kar do', 'haan close kar do', 'close kar dijiye']) expect([t, /stop/.test(classifyInbound(t))]).toEqual([t, false]);
  });
  it('N80: names and small words alone do not say Hinglish in a longer message', () => {
    for (const t of ['My name is Diya Kar and I live in Pune', 'I scored par in golf and lo I won', 'My friend Lo Kar told me about this']) expect([t, chatVoiceOf([t]), chatVoiceOf([t, 'kya kaam hai'])]).toEqual([t, 'en', 'hi']);
    for (const t of ['kal subah call kar lo', 'kar lo', 'call kar na bhai', 'mujhe kal call kar dena']) expect([t, chatVoiceOf([t])]).toEqual([t, 'hi']);
  });
  it('N8: the language of a chat follows their newest message that shows one', () => {
    expect(chatVoiceOf(['ok', 'kya kaam hai ye?'])).toBe('hi');
    expect(chatVoiceOf(['ok ji', 'call me now', 'Where is the office located?', 'kya kaam hai'])).toBe('en');
    expect(chatVoiceOf(['yes', 'मुझे बताइए'])).toBe('hi');
    expect(chatVoiceOf([])).toBe('en');
  });
});
