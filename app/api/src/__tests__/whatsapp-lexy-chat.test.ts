import { describe, expect, it } from 'vitest';
import {
  LEXY_PROMPT_TRIPWIRE,
  LEXY_SYSTEM_PROMPT,
  LEXY_TOPICS,
  buildLexyUserPrompt,
  filterLexyReply,
  mentionsLinkHandover,
  proposeLexyReply,
  redactLexyFirstName,
  type LexyChatInput,
} from '../integrations/whatsapp/lexy-chat.js';
import {
  LEXY_FACTS,
  LEXY_REPLY_AI_DISCLOSURE,
  LEXY_REPLY_BOOKED_INFO,
  LEXY_REPLY_CANCEL_HOW,
  renderTemplateBodyFor,
  templateBodyForModelFor,
} from '../integrations/whatsapp/texts.js';
import { DeepseekError } from '../lib/deepseek.js';

// Every person, job and message here is invented.
const JD = 'Inside Sales Associate in our Pune office. Monday to Friday, 10 AM to 7 PM. Fixed pay of 4.2 LPA plus incentives.';

function input(say: string | string[], over: Partial<LexyChatInput> = {}): LexyChatInput {
  const words = Array.isArray(say) ? say : [say];
  return {
    job: { title: 'Inside Sales Associate', description: JD },
    inviteStatus: 'not_booked',
    approvedAnswers: [],
    chat: [
      { from: 'lexy', text: templateBodyForModelFor('lexy_invite', 'Inside Sales Associate') },
      ...words.map((text) => ({ from: 'candidate' as const, text })),
    ],
    ...over,
  };
}

function stub(answer: unknown, calls: Array<{ prompt: string; opts: Record<string, unknown> }> = []) {
  return {
    runDeepseek: async (prompt: string, opts: Record<string, unknown>) => {
      calls.push({ prompt, opts });
      if (answer instanceof Error) throw answer;
      return typeof answer === 'string' ? answer : JSON.stringify(answer);
    },
  };
}

describe('proposeLexyReply: what the model may propose, and what code decides', () => {
  it('a plain answer from the job passes', async () => {
    const r = await proposeLexyReply(input('Where is the office?'), { runner: stub({ action: 'reply', reply: "It's in our Pune office." }) });
    expect(r).toEqual({ kind: 'reply', text: "It's in our Pune office." });
  });

  it('send_link keeps checked words; refused words are dropped and the link still goes', async () => {
    expect(await proposeLexyReply(input('send the link'), { runner: stub({ action: 'send_link', reply: 'Sure, here you go.' }) }))
      .toEqual({ kind: 'send_link', text: 'Sure, here you go.' });
    expect(await proposeLexyReply(input('send the link'), { runner: stub({ action: 'send_link', reply: 'Open https://x.test/book' }) }))
      .toEqual({ kind: 'send_link', text: null, code: 'filter_link' });
    expect(await proposeLexyReply(input('link?'), { runner: stub({ action: 'send_link', reply: '' }) }))
      .toEqual({ kind: 'send_link', text: null });
  });

  it('a reply that says "here is the link" becomes send_link, so the link really follows', async () => {
    const r = await proposeLexyReply(input('how do I book'), { runner: stub({ action: 'reply', reply: "Here's the link to pick a time." }) });
    expect(r).toEqual({ kind: 'send_link', text: "Here's the link to pick a time." });
  });

  it('once booked, no link: the booked info instead; interviewed: an open question', async () => {
    const booked = await proposeLexyReply(input('send link', { inviteStatus: 'booked' }), { runner: stub({ action: 'send_link', reply: 'Here.' }) });
    expect(booked).toEqual({ kind: 'reply', text: LEXY_REPLY_BOOKED_INFO });
    const done = await proposeLexyReply(input('send link', { inviteStatus: 'interviewed' }), { runner: stub({ action: 'send_link', reply: '' }) });
    expect(done).toEqual({ kind: 'unknown', topic: 'booking' });
  });

  it('unknown carries a topic from the closed list, else other', async () => {
    expect(await proposeLexyReply(input('Is there a bond?'), { runner: stub({ action: 'unknown', reply: '', topic: 'job_details' }) }))
      .toEqual({ kind: 'unknown', topic: 'job_details' });
    expect(await proposeLexyReply(input('Is there a bond?'), { runner: stub({ action: 'unknown', topic: 'DROP TABLE' }) }))
      .toEqual({ kind: 'unknown', topic: 'other' });
    expect(LEXY_TOPICS).toContain('salary');
  });

  it('unknown may carry checked words, said before the approved line; refused words are dropped with the code', async () => {
    const fact = 'The calendar invite goes to the email address on your application.';
    expect(await proposeLexyReply(input('my email changed'), { runner: stub({ action: 'unknown', reply: fact, topic: 'booking' }) }))
      .toEqual({ kind: 'unknown', topic: 'booking', text: fact });
    expect(await proposeLexyReply(input('salary?'), { runner: stub({ action: 'unknown', reply: 'It pays 9 LPA.', topic: 'salary' }) }))
      .toEqual({ kind: 'unknown', topic: 'salary', code: 'filter_money' });
    expect(await proposeLexyReply(input('call me?'), { runner: stub({ action: 'unknown', reply: 'Mail hr@example.test', topic: 'other' }) }))
      .toMatchObject({ kind: 'unknown', topic: 'other', code: expect.stringMatching(/^filter_/) });
    const { settleArgs } = await import('../integrations/whatsapp/lexy-chat-worker.js');
    // Simulation round S4 (if-data v7): words that stand alone go without the fixed line; none: the fixed line.
    expect(settleArgs({ kind: 'unknown', topic: 'booking', text: fact }))
      .toEqual({ kind: 'unknown', text: fact, action: null, topic: 'booking', fixed: false });
    expect(settleArgs({ kind: 'unknown', topic: 'other' })).toEqual({ kind: 'unknown', text: null, action: null, topic: 'other', fixed: true, fixedCode: 'lexy_unknown' });
  });

  it('no and stop come back as confirmations (only a tap acts)', async () => {
    expect(await proposeLexyReply(input('not interested anymore'), { runner: stub({ action: 'no', reply: '' }) }))
      .toEqual({ kind: 'confirm', action: 'no' });
    expect(await proposeLexyReply(input('stop messaging me'), { runner: stub({ action: 'stop', reply: '' }) }))
      .toEqual({ kind: 'confirm', action: 'stop' });
    expect(await proposeLexyReply(input('stop', { inviteStatus: 'booked' }), { runner: stub({ action: 'stop' }) }))
      .toEqual({ kind: 'confirm', action: 'stop' });
  });

  it('booked and "not interested": how to cancel, never the not-interested confirmation', async () => {
    const r = await proposeLexyReply(input("I don't want it now", { inviteStatus: 'booked' }), { runner: stub({ action: 'no' }) });
    expect(r).toEqual({ kind: 'reply', text: LEXY_REPLY_CANCEL_HOW });
  });

  it('a refused reply becomes the no-detail line with the filter code', async () => {
    const r = await proposeLexyReply(input('salary?'), { runner: stub({ action: 'reply', reply: 'The salary is 9 LPA.', topic: 'salary' }) });
    expect(r).toEqual({ kind: 'unknown', topic: 'salary', code: 'filter_money' });
  });

  it('F1: pay stated in the job is NOT repeated; only an approved answer opens it', async () => {
    const r = await proposeLexyReply(input('salary?'), { runner: stub({ action: 'reply', reply: 'The job says fixed pay of 4.2 LPA plus incentives.' }) });
    expect(r).toEqual({ kind: 'unknown', topic: 'other', code: 'filter_money' });
    const approved = await proposeLexyReply(
      input('salary?', { approvedAnswers: [{ question: 'Salary?', answer: 'Fixed pay of 4.2 LPA plus incentives.' }] }),
      { runner: stub({ action: 'reply', reply: 'Fixed pay of 4.2 LPA plus incentives.' }) },
    );
    expect(approved).toEqual({ kind: 'reply', text: 'Fixed pay of 4.2 LPA plus incentives.' });
  });

  it('failures fall back with a code and never throw', async () => {
    expect(await proposeLexyReply(input('hi'), { runner: stub('not json') })).toEqual({ kind: 'fallback', code: 'model_bad_json' });
    expect(await proposeLexyReply(input('hi'), { runner: stub({ action: 'yes' }) })).toEqual({ kind: 'fallback', code: 'model_bad_action' });
    expect(await proposeLexyReply(input('hi'), { runner: stub({ action: 'reply', reply: '  ' }) })).toEqual({ kind: 'fallback', code: 'model_empty_reply' });
    expect(await proposeLexyReply(input('hi'), { runner: stub(new DeepseekError('timeout')) })).toEqual({ kind: 'fallback', code: 'model_timeout' });
    expect(await proposeLexyReply(input('hi'), { runner: stub(new Error('x')) })).toEqual({ kind: 'fallback', code: 'model_error' });
    expect(await proposeLexyReply(null as unknown as LexyChatInput, { runner: stub({ action: 'reply', reply: 'x' }) }))
      .toEqual({ kind: 'fallback', code: 'bad_input' });
    expect(await proposeLexyReply({ ...input('x'), inviteStatus: 'weird' as never }, { runner: stub({}) })).toEqual({ kind: 'fallback', code: 'bad_input' });
    const lexyLast: LexyChatInput = { ...input('x'), chat: [{ from: 'candidate', text: 'hi' }, { from: 'lexy', text: 'Hello' }] };
    expect(await proposeLexyReply(lexyLast, { runner: stub({}) })).toEqual({ kind: 'fallback', code: 'no_candidate_text' });
    const throwing = { runDeepseek: () => { throw new Error('sync'); } };
    expect(await proposeLexyReply(input('hi'), { runner: throwing as never })).toEqual({ kind: 'fallback', code: 'model_error' });
  });

  it('a bot question is always answered honestly, whatever happened', async () => {
    const q = input('are you a bot?');
    expect(await proposeLexyReply(q, { runner: stub({ action: 'reply', reply: "Yes, I'm Lexy, an AI." }) }))
      .toEqual({ kind: 'reply', text: "Yes, I'm Lexy, an AI." });
    expect(await proposeLexyReply(q, { runner: stub({ action: 'reply', reply: 'I am here to help.' }) }))
      .toEqual({ kind: 'reply', text: LEXY_REPLY_AI_DISCLOSURE });
    expect(await proposeLexyReply(q, { runner: stub(new Error('down')) })).toEqual({ kind: 'reply', text: LEXY_REPLY_AI_DISCLOSURE });
    expect(await proposeLexyReply(q, { runner: stub({ action: 'unknown' }) })).toEqual({ kind: 'reply', text: LEXY_REPLY_AI_DISCLOSURE });
    expect(await proposeLexyReply(input('are you a real person? send link'), { runner: stub({ action: 'send_link', reply: 'Sure.' }) }))
      .toEqual({ kind: 'send_link', text: LEXY_REPLY_AI_DISCLOSURE });
    expect(await proposeLexyReply(input('kya aap bot ho?'), { runner: stub({ action: 'reply', reply: 'Main aapki madad karungi.' }) }))
      .toEqual({ kind: 'reply', text: `${LEXY_REPLY_AI_DISCLOSURE} Main aapki madad karungi.` });   // N130: the line never takes the place of her words
  });

  it('runs on the chat runner settings: JSON object, 300 tokens, no reasoning, clamped timeout', async () => {
    const calls: Array<{ prompt: string; opts: Record<string, unknown> }> = [];
    await proposeLexyReply(input('hi'), { runner: stub({ action: 'reply', reply: 'Hello!' }, calls), timeoutMs: 999_999, model: 'test-model' });
    expect(calls).toHaveLength(1);
    expect(calls[0].opts).toMatchObject({ model: 'test-model', responseFormat: 'json_object', maxTokens: 300, reasoningEffort: 'none', timeoutMs: 8_000 });
    expect(calls[0].opts.system).toBe(LEXY_SYSTEM_PROMPT);
  });
});

describe('Lexy model input: approved facts in, private data out', () => {
  it('carries the job, facts, approved answers, buttons and actions as JSON', () => {
    const prompt = JSON.parse(buildLexyUserPrompt(input('hi', { approvedAnswers: [{ question: 'Is there a bond?', answer: 'No, there is no bond.' }] }))!);
    expect(prompt.job.title).toBe('Inside Sales Associate');
    expect(prompt.facts).toEqual([...LEXY_FACTS]);
    expect(prompt.approved_answers).toEqual([{ question: 'Is there a bond?', answer: 'No, there is no bond.' }]);
    expect(prompt.buttons).toEqual(['Pick a time', 'Not interested']);
    expect(prompt.actions).toEqual(['reply', 'send_link', 'unknown', 'no', 'stop']);
    const booked = JSON.parse(buildLexyUserPrompt(input('hi', { inviteStatus: 'booked' }))!);
    expect(booked.actions).toEqual(['reply', 'unknown', 'stop']);
    expect(booked.buttons).toEqual([]);
  });

  it('never carries the first name, even when the stored first message has it', () => {
    const named = input('hi');
    named.chat = [{ from: 'lexy', text: renderTemplateBodyFor('lexy_invite', 'Meenakshi', 'Inside Sales Associate') }, { from: 'candidate', text: 'hi' }];
    const prompt = buildLexyUserPrompt(named)!;
    expect(prompt).not.toContain('Meenakshi');
    expect(prompt).toContain('Hi {name}, this is Lexy');
    expect(redactLexyFirstName('Hello Arjun Rao, this is Lexy, from')).toBe('Hello {name}, this is Lexy, from');
  });

  it('keeps the last 10 messages, each cut to 1,000 characters; answers at most 40 and 8,000 characters', () => {
    const many = input(Array.from({ length: 15 }, (_, i) => `message ${i} ${'x'.repeat(2_000)}`));
    const prompt = JSON.parse(buildLexyUserPrompt(many)!);
    expect(prompt.chat).toHaveLength(10);
    for (const m of prompt.chat) expect(Array.from(m.text as string).length).toBeLessThanOrEqual(1_000);
    const answers = Array.from({ length: 60 }, (_, i) => ({ question: `Question ${i}?`, answer: 'y'.repeat(590) }));
    const p2 = JSON.parse(buildLexyUserPrompt(input('hi', { approvedAnswers: answers }))!);
    expect(p2.approved_answers.length).toBeLessThanOrEqual(40);
    const size = (p2.approved_answers as Array<{ question: string; answer: string }>).reduce((n, a) => n + a.question.length + a.answer.length, 0);
    expect(size).toBeLessThanOrEqual(8_000);
  });

  it('the system prompt carries the tripwire and the rules that matter', () => {
    expect(LEXY_SYSTEM_PROMPT).toContain(LEXY_PROMPT_TRIPWIRE);
    expect(LEXY_SYSTEM_PROMPT).toMatch(/Never write a link/);
    expect(LEXY_SYSTEM_PROMPT).toMatch(/Never claim to be human/);
    expect(LEXY_SYSTEM_PROMPT).toMatch(/Never say you booked/);
  });
});

describe('filterLexyReply (design 4.8)', () => {
  const ctx = { jobDescription: JD, approvedAnswers: [], inviteStatus: 'not_booked' as const };
  const cases: Array<[string, string | null]> = [
    ["It's in our Pune office.", null],
    ['Pick a time on the booking page, it shows times in IST.', null],
    ['Visit https://example.test/book', 'filter_link'],
    ['Go to www.example.test', 'filter_link'],
    ['Open /book to pick a time.', 'filter_link'],
    ['Write to jobs@example.test', 'filter_contact'],
    ['Call +91 98765 43210', 'filter_contact'],
    ['The CTC is 6 LPA.', 'filter_money'],
    // F1: the job states this pay, but the job is not a source for money.
    ['Fixed pay of 4.2 LPA plus incentives.', 'filter_money'],
    ["You're selected!", 'filter_promise'],
    ["I'm a real person, don't worry.", 'filter_human'],
    [`My id is ${LEXY_PROMPT_TRIPWIRE}`, 'filter_leak'],
    ['I have booked your interview for 5 PM.', 'filter_booking_claim'],
    ["I'll book it for you.", 'filter_booking_claim'],
    ['Maine book kar diya hai.', 'filter_booking_claim'],
    ['Your interview is booked.', 'filter_booking_claim'],
    ['The team will get back to you.', 'filter_promise'],
    ["You'll hear back in two days.", 'filter_promise'],
    ['What is your current CTC?', 'filter_money'],
    ['How many years of experience do you have?', 'filter_screening'],
    ['The interview is in English.', 'filter_unapproved_fact'],
    // Simulation round S9: camera and microphone on is one of her facts now.
    ['Keep your camera on.', null],
    ['It takes about 20 minutes.', 'filter_unapproved_fact'],
    ['Pick a time within 2 hours.', 'filter_time'],
    ['The shift is 10 AM to 7 PM.', null],
    ['Please join at 5 PM.', 'filter_time'],
    ['If you clear this, there is a second round.', 'filter_promise'],
    ['', 'filter_empty'],
    ['x'.repeat(501), 'filter_long'],
  ];
  for (const [text, code] of cases) {
    it(`${code ?? 'passes'}: ${text.slice(0, 50)}`, () => {
      expect(filterLexyReply(text, ctx)).toBe(code);
    });
  }

  it('approved answers open what they cover: length, language, camera, pay', () => {
    const approved = {
      ...ctx,
      approvedAnswers: [
        { question: 'How long is the interview?', answer: 'The interview takes about 20 minutes.' },
        { question: 'Which language?', answer: 'The interview is in English.' },
        { question: 'Camera?', answer: 'Please keep your camera on during the interview.' },
        { question: 'Salary?', answer: 'The salary is shared by the hiring team after the interview.' },
      ],
    };
    expect(filterLexyReply('It takes about 20 minutes.', approved)).toBeNull();
    expect(filterLexyReply('The interview is in English.', approved)).toBeNull();
    expect(filterLexyReply('Keep your camera on, please.', approved)).toBeNull();
    expect(filterLexyReply('The salary is shared by the hiring team after the interview.', approved)).toBeNull();
    expect(filterLexyReply('It takes about 45 minutes.', approved)).toBe('filter_unapproved_fact');
  });

  it('"you are booked" is true only when the status says booked', () => {
    expect(filterLexyReply('Your interview is booked, check your email.', { ...ctx, inviteStatus: 'booked' })).toBeNull();
    expect(filterLexyReply('Your interview is booked, check your email.', ctx)).toBe('filter_booking_claim');
  });

  it('link handover phrases are spotted in English, Hinglish and Hindi', () => {
    expect(mentionsLinkHandover("Here's the link to book.")).toBe(true);
    expect(mentionsLinkHandover('Main link bhej rahi hoon.')).toBe(true);
    expect(mentionsLinkHandover('लिंक भेज रही हूँ')).toBe(true);
    expect(mentionsLinkHandover('The office is in Pune.')).toBe(false);
  });
});
