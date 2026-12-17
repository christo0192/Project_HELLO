/**
 * M052: Christy answers from the answers staff approved in HIKU, as Lexy does. Pins: without answers
 * (not read, 0222 missing) the prompt, the system prompt and the filter are exactly as before; with
 * answers the model sees them and the approved-answers rule, and money, lengths of time and clock
 * times pass only when the exact words are in an approved answer or the job; the worker reads them
 * once a tick, keeps bot christy or both for all jobs or this job, and a failed read changes nothing.
 * Every person, job and answer is invented.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  APPROVED_ANSWERS_RULE,
  CHAT_SYSTEM_PROMPT,
  buildChatUserPrompt,
  chatSystemPromptFor,
  filterReply,
  proposeChatReply,
  type ChatInput,
} from '../integrations/whatsapp/chat.js';
import { answersForChristy, readAnswerRows, runChatTick } from '../integrations/whatsapp/chat-worker.js';
import type { ClaimedChat, Json, WhatsappStore } from '../integrations/whatsapp/store.js';

const JD = 'Inside Sales Associate in our Pune office, Monday to Friday.';
const SALARY = { question: 'What is the salary?', answer: 'The fixed pay is 4.2 LPA plus incentives.' };
const LENGTH = { question: 'How long is the call?', answer: 'The phone screening takes about 15 minutes.' };

function input(say: string, over: Partial<ChatInput> = {}): ChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: JD },
    lane: 'cold',
    state: 'asked',
    allowed: ['yes', 'no', 'stop'],
    hours: { open: '09:00', close: '21:00' },
    chat: [{ from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: say }],
    ...over,
  };
}

function runner(answer: unknown, seen: Array<{ prompt: string; system: unknown }> = []) {
  return {
    runDeepseek: async (prompt: string, opts?: { system?: unknown }) => {
      seen.push({ prompt, system: opts?.system });
      return JSON.stringify(answer);
    },
  };
}

describe('Christy with approved answers (chat.ts)', () => {
  it('without answers the prompt and the system prompt are exactly as before', async () => {
    expect(JSON.parse(buildChatUserPrompt(input('salary?'))!)).not.toHaveProperty('approved_answers');
    expect(JSON.parse(buildChatUserPrompt(input('salary?', { approvedAnswers: [] }))!)).not.toHaveProperty('approved_answers');
    const seen: Array<{ prompt: string; system: unknown }> = [];
    await proposeChatReply(input('salary?'), { runner: runner({ action: 'handoff', reply: '' }, seen) });
    expect(seen[0].system).toBe(CHAT_SYSTEM_PROMPT);
    expect(chatSystemPromptFor(false)).toBe(CHAT_SYSTEM_PROMPT);
  });

  it('with answers the model sees them and the rule that lets it use them', async () => {
    const seen: Array<{ prompt: string; system: unknown }> = [];
    await proposeChatReply(input('salary?', { approvedAnswers: [SALARY] }), { runner: runner({ action: 'handoff', reply: '' }, seen) });
    expect(JSON.parse(seen[0].prompt).approved_answers).toEqual([SALARY]);
    expect(seen[0].system).toBe(`${CHAT_SYSTEM_PROMPT}\n${APPROVED_ANSWERS_RULE}`);
  });

  it('answers are capped at 40 and 8,000 characters', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ question: `Question ${i}?`, answer: 'y'.repeat(590) }));
    const sent = JSON.parse(buildChatUserPrompt(input('x', { approvedAnswers: many }))!).approved_answers as Array<{ question: string; answer: string }>;
    expect(sent.length).toBeLessThanOrEqual(40);
    expect(sent.reduce((n, a) => n + a.question.length + a.answer.length, 0)).toBeLessThanOrEqual(8_000);
  });

  it('the approved pay is said as written; a different amount is still refused', async () => {
    const ok = await proposeChatReply(input('salary?', { approvedAnswers: [SALARY] }), {
      runner: runner({ action: 'reply', reply: 'The fixed pay is 4.2 LPA plus incentives.' }),
    });
    expect(ok).toEqual({ kind: 'reply', text: 'The fixed pay is 4.2 LPA plus incentives.' });
    const invented = await proposeChatReply(input('salary?', { approvedAnswers: [SALARY] }), {
      runner: runner({ action: 'reply', reply: 'The pay is 6 LPA.' }),
    });
    expect(invented).toEqual({ kind: 'handoff', code: 'filter_money' });
    const without = await proposeChatReply(input('salary?'), { runner: runner({ action: 'reply', reply: 'The fixed pay is 4.2 LPA plus incentives.' }) });
    expect(without).toEqual({ kind: 'handoff', code: 'filter_money' });
  });

  it('filterReply: unchanged without approved text; money, lengths and times open only for the exact words', () => {
    expect(filterReply('The fixed pay is 4.2 LPA.')).toBe('filter_money');
    expect(filterReply('The fixed pay is 4.2 LPA.', undefined, 'Fixed pay is 4.2 LPA.')).toBe('filter_money');
    const approved = `${SALARY.question}\n${SALARY.answer}\n${LENGTH.question}\n${LENGTH.answer}\nThe office opens at 10:30 AM.`;
    expect(filterReply('The fixed pay is 4.2 LPA plus incentives.', undefined, JD, undefined, approved)).toBeNull();
    expect(filterReply('The fixed pay is 5 LPA.', undefined, JD, undefined, approved)).toBe('filter_money');
    // F1: the job description is never a source for money, answers read or not.
    expect(filterReply('Fixed pay of 4.2 LPA.', undefined, 'Fixed pay of 4.2 LPA.', undefined, '')).toBe('filter_money');
    expect(filterReply('It takes about 15 minutes.', undefined, JD, undefined, approved)).toBeNull();
    expect(filterReply('It takes about 15 minutes.', undefined, JD)).toBe('filter_call_fact');
    expect(filterReply('It takes about 25 minutes.', undefined, JD, undefined, approved)).toBe('filter_call_fact');
    expect(filterReply('The office opens at 10:30 AM.', undefined, JD, undefined, approved)).toBeNull();
    expect(filterReply('The office opens at 10:30 AM.', undefined, JD)).toBe('filter_time');
    // Links, contacts and promises stay refused whatever an answer says.
    expect(filterReply('See https://example.test', undefined, JD, undefined, 'See https://example.test')).toBe('filter_link');
    expect(filterReply("You're selected!", undefined, JD, undefined, "You're selected!")).toBe('filter_promise');
  });
});

const ITEM: ClaimedChat = {
  thread_id: '00000000-0000-4000-8000-0000000000c1',
  lane: 'cold',
  state: 'asked',
  claimed_at: '2026-12-18T05:00:00.000Z',
  job_title: 'Inside Sales Associate',
  job_description: JD,
  deferrals_left: 2,
  chat: [{ from: 'candidate', kind: 'text', text: 'salary?' }],
};

const ROWS: Json = {
  status: 'ok',
  items: [
    { id: 'a1', bot: 'christy', job_mapping_id: null, job_title: null, question: 'Q all jobs?', answer: 'A1.', status: 'active' },
    { id: 'a2', bot: 'both', job_mapping_id: 'm-1', job_title: 'Inside Sales Associate', question: 'Q this job?', answer: 'A2.', status: 'active' },
    { id: 'a3', bot: 'lexy', job_mapping_id: null, job_title: null, question: 'Q lexy only?', answer: 'A3.', status: 'active' },
    { id: 'a4', bot: 'christy', job_mapping_id: 'm-2', job_title: 'Another Role', question: 'Q other job?', answer: 'A4.', status: 'active' },
    { id: 'a5', bot: 'christy', job_mapping_id: null, job_title: null, question: 'Q archived?', answer: 'A5.', status: 'archived' },
  ],
};

function store(answers: (() => Promise<Json>) | undefined): WhatsappStore {
  return {
    chatClaim: vi.fn(async () => ({ status: 'ok', items: [ITEM, { ...ITEM, thread_id: '00000000-0000-4000-8000-0000000000c2' }] })),
    chatSettle: vi.fn(async () => ({ status: 'ok', sent: 'chat' })),
    ...(answers ? { answersList: vi.fn(answers) } : {}),
  } as unknown as WhatsappStore;
}

describe('Christy with approved answers (chat-worker.ts)', () => {
  it('keeps bot christy or both, for every job or this job, active only', () => {
    expect(answersForChristy(readAnswerRows(ROWS), 'Inside Sales Associate')).toEqual([
      { question: 'Q all jobs?', answer: 'A1.' },
      { question: 'Q this job?', answer: 'A2.' },
    ]);
    expect(answersForChristy(readAnswerRows(ROWS), null)).toEqual([{ question: 'Q all jobs?', answer: 'A1.' }]);
    expect(answersForChristy(null, 'Inside Sales Associate')).toBeUndefined();
    expect(readAnswerRows({ status: 'not_deployed' })).toBeNull();
    expect(readAnswerRows({ status: 'db_error' })).toBeNull();
    expect(readAnswerRows(null)).toBeNull();
  });

  it('reads once a tick and passes the thread its answers', async () => {
    const s = store(async () => ROWS);
    const propose = vi.fn(async () => ({ kind: 'handoff' as const }));
    await runChatTick({ store: s, dailyTurns: 300, propose });
    expect(s.answersList).toHaveBeenCalledTimes(1);
    expect(propose).toHaveBeenCalledTimes(2);
    expect((propose.mock.calls[0] as unknown as [ChatInput])[0].approvedAnswers).toEqual([
      { question: 'Q all jobs?', answer: 'A1.' },
      { question: 'Q this job?', answer: 'A2.' },
    ]);
  });

  it('0222 missing, a failed read or a store without the read: the input is exactly as before', async () => {
    for (const s of [
      store(async () => ({ status: 'not_deployed' })),
      store(async () => { throw new Error('down'); }),
      store(undefined),
    ]) {
      const propose = vi.fn(async () => ({ kind: 'handoff' as const }));
      const log = vi.fn();
      await runChatTick({ store: s, dailyTurns: 300, propose, log });
      const sent = (propose.mock.calls[0] as unknown as [ChatInput])[0];
      expect(sent).not.toHaveProperty('approvedAnswers');
      for (const call of log.mock.calls) expect(JSON.stringify(call)).not.toMatch(/A1|Q all/);
    }
  });

  it('nothing claimed: no read', async () => {
    const s = store(async () => ROWS);
    (s.chatClaim as ReturnType<typeof vi.fn>).mockResolvedValue({ status: 'ok', items: [] });
    await runChatTick({ store: s, dailyTurns: 300, propose: vi.fn() });
    expect(s.answersList).not.toHaveBeenCalled();
  });
});

describe('wa-chat-4 / wa-lexy-2: the first real run\'s mistakes are refused by code for both bots', () => {
  it('both system prompts stay within the runner\'s 4,000 characters, with answers too', async () => {
    const { LEXY_SYSTEM_PROMPT } = await import('../integrations/whatsapp/lexy-chat.js');
    expect(chatSystemPromptFor(true).length).toBeLessThanOrEqual(4000);
    expect(LEXY_SYSTEM_PROMPT.length).toBeLessThanOrEqual(4000);
  });

  it.each([
    ['You shared your number with us when you applied.', 'filter_source'],
    ['We got your number from Naukri.', 'filter_source'],
    ['We found your profile on LinkedIn.', 'filter_source'],
    ['Aapne apna number application mein diya tha.', 'filter_source'],
    ['If it is still not there, tell me and I will help you sort it out.', 'filter_offer'],
    ['Let me check with the team for you.', 'filter_offer'],
    ["I'll look into it.", 'filter_offer'],
    ['Main check karke batati hoon.', 'filter_offer'],
    ['Booking page par interview book kar sakti hain.', 'filter_gender'],
    ['Aap apna time chun sakti ho.', 'filter_gender'],
    ['आप समय चुन सकती हैं।', 'filter_gender'],
  ])('refuses %s', (text, code) => {
    expect(filterReply(text)).toBe(code);
  });

  it.each([
    "Your number is on your record with Interview Kickstart. You can tell me to stop anytime.",
    'Main aapko call kar sakti hoon, bas Yes, call me tap kijiye.',
    'Aap booking page par apna time chun sakte hain.',
    'Apna time chuniye.',
    "I'll call you shortly.",
    'We came across your profile and thought the role may suit you.',
  ])('lets through %s', (text) => {
    expect(filterReply(text, undefined, '', { lane: 'warm', state: 'notice_sent' })).toBeNull();
  });
});
