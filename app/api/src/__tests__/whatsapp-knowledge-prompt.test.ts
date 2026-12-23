/**
 * M057 Bot knowledge: what reaches the model (spec 3.4). The safety is parity: with no knowledge, an empty
 * knowledge, or a pay text but no pay question, the system prompt and the user message of both bots are
 * byte for byte what they are without the field. Neither system prompt ever changes (Christy's is at the
 * runner's 4,000-character cap, challenge B1); everything new travels in the user json, only when sent.
 * Pay items never reach the model (challenge B3). Every person, job and text is invented.
 */
import { describe, expect, it } from 'vitest';
import {
  CHAT_SYSTEM_PROMPT,
  CHRISTY_KNOWLEDGE_NOTE_QUESTIONS,
  PAY_NOTE,
  buildChatUserPrompt,
  chatPromptVersionFor,
  chatSystemPromptFor,
  proposeChatReply,
  type ChatInput,
} from '../integrations/whatsapp/chat.js';
import {
  KNOWLEDGE_PAY_NOTE,
  KNOWLEDGE_RULE_CHRISTY,
  KNOWLEDGE_RULE_LEXY,
  LEXY_BOOKING_GENUINE_FACT,
  WEBSITE_RULE,
  turnKnowledgeFrom,
  type KnowledgeTrace,
  type TurnKnowledge,
} from '../integrations/whatsapp/knowledge.js';
import {
  LEXY_SYSTEM_PROMPT,
  buildLexyUserPrompt,
  lexyPromptVersionFor,
  proposeLexyReply,
  type LexyChatInput,
} from '../integrations/whatsapp/lexy-chat.js';
import { LEXY_FACTS } from '../integrations/whatsapp/texts.js';

const JD = 'Inside sales for an online upskilling programme. Work from the HSR Layout office, Bengaluru.';
const id = (n: number) => `0c000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function christy(latest: string, extra: Partial<ChatInput> = {}): ChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: JD },
    lane: 'warm',
    state: 'notice_sent',
    allowed: ['no', 'tomorrow', 'stop'],
    hours: { open: '09:00', close: '21:00' },
    chat: [{ from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: latest }],
    ...extra,
  };
}

function lexy(latest: string, extra: Partial<LexyChatInput> = {}): LexyChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: JD },
    inviteStatus: 'not_booked',
    approvedAnswers: [],
    chat: [{ from: 'lexy', text: 'Hi {name}, this is Lexy from Interview Kickstart.' }, { from: 'candidate', text: latest }],
    ...extra,
  };
}

const EMPTY: TurnKnowledge = { items: [], payText: null, payItemId: null, website: null };
const PAY_ONLY: TurnKnowledge = { items: [], payText: 'Fixed pay is 4.5 LPA plus monthly incentives.', payItemId: id(90), website: null };
const ITEMS: TurnKnowledge = {
  items: [
    { id: id(1), heading: 'location', question: null, text: 'The office is in HSR Layout, Bengaluru, near the metro.' },
    { id: id(2), heading: 'timings', question: 'What are the shift timings?', text: 'Shifts are 10 AM to 7 PM, Monday to Saturday.' },
  ],
  payText: null,
  payItemId: null,
  website: null,
};

/** A runner that records every prompt and system prompt and answers the given model json. */
function recorder(answer: Record<string, unknown> = { action: 'reply', reply: 'Happy to help with that.' }) {
  const seen: Array<{ prompt: string; system: string | undefined }> = [];
  return {
    seen,
    runner: { runDeepseek: async (prompt: string, opts?: { system?: string }) => { seen.push({ prompt, system: opts?.system }); return JSON.stringify(answer); } },
  };
}

describe('M057 prompt: parity and placement', () => {
  it('christy: no knowledge, empty knowledge and pay text without a pay question give identical bytes', async () => {
    for (const latest of ['Where is the office?', 'ok thanks', 'are you a bot?']) {
      const base = buildChatUserPrompt(christy(latest));
      expect(base).not.toBeNull();
      expect(buildChatUserPrompt(christy(latest, { knowledge: undefined }))).toBe(base);
      expect(buildChatUserPrompt(christy(latest, { knowledge: EMPTY }))).toBe(base);
      expect(buildChatUserPrompt(christy(latest, { knowledge: PAY_ONLY }))).toBe(base);
      // Through the real proposal: the same user message, the same system prompt, the same result.
      const runs = [];
      for (const knowledge of [undefined, EMPTY, PAY_ONLY]) {
        const r = recorder();
        const result = await proposeChatReply(christy(latest, knowledge === undefined ? {} : { knowledge }), { runner: r.runner });
        runs.push({ seen: r.seen, result });
      }
      expect(runs[1]).toEqual(runs[0]);
      expect(runs[2]).toEqual(runs[0]);
      expect(runs[0].seen[0].system).toBe(CHAT_SYSTEM_PROMPT);
      expect(runs[0].seen[0].prompt).not.toMatch(/knowledge|website/);
    }
  });

  it('lexy: the same three give identical bytes', async () => {
    for (const latest of ['How long is the interview?', 'thanks', 'is this real?']) {
      const base = buildLexyUserPrompt(lexy(latest));
      expect(base).not.toBeNull();
      expect(buildLexyUserPrompt(lexy(latest, { knowledge: EMPTY }))).toBe(base);
      expect(buildLexyUserPrompt(lexy(latest, { knowledge: PAY_ONLY }))).toBe(base);
      const runs = [];
      for (const knowledge of [undefined, EMPTY, PAY_ONLY]) {
        const r = recorder();
        const result = await proposeLexyReply(lexy(latest, knowledge === undefined ? {} : { knowledge }), { runner: r.runner });
        runs.push({ seen: r.seen, result });
      }
      expect(runs[1]).toEqual(runs[0]);
      expect(runs[2]).toEqual(runs[0]);
      expect(runs[0].seen[0].system).toBe(LEXY_SYSTEM_PROMPT);
      expect(JSON.parse(runs[0].seen[0].prompt).facts).toEqual([...LEXY_FACTS]);
    }
  });

  it('christy: knowledge and knowledge_rule sit right after job', () => {
    const json = JSON.parse(buildChatUserPrompt(christy('Where is the office?', { knowledge: ITEMS })) as string);
    expect(Object.keys(json).slice(0, 5)).toEqual(['task', 'job', 'knowledge', 'knowledge_rule', 'lane']);
    expect(json.knowledge).toEqual([
      { heading: 'Location and office', text: 'The office is in HSR Layout, Bengaluru, near the metro.' },
      { heading: 'Timings', question: 'What are the shift timings?', text: 'Shifts are 10 AM to 7 PM, Monday to Saturday.' },
    ]);
    expect(json.knowledge_rule).toBe(KNOWLEDGE_RULE_CHRISTY);
    // No item id reaches the model.
    expect(JSON.stringify(json)).not.toContain(id(1));
    // Without knowledge, the keys are today's.
    expect(Object.keys(JSON.parse(buildChatUserPrompt(christy('Where is the office?')) as string)).slice(0, 3)).toEqual(['task', 'job', 'lane']);
  });

  it('lexy: knowledge and knowledge_rule sit right after job', () => {
    const json = JSON.parse(buildLexyUserPrompt(lexy('How do I reach the office?', { knowledge: ITEMS })) as string);
    expect(Object.keys(json).slice(0, 5)).toEqual(['task', 'job', 'knowledge', 'knowledge_rule', 'invite_status']);
    expect(json.knowledge_rule).toBe(KNOWLEDGE_RULE_LEXY);
    expect(json.facts).toEqual([...LEXY_FACTS]);
    expect(json.actions).not.toContain('website');
  });

  it('system prompts never change and stay under 4,000 characters with the longest knowledge', async () => {
    // 40 items, 8,000 characters: the most a turn may carry.
    const longest: TurnKnowledge = {
      items: Array.from({ length: 40 }, (_, i) => ({ id: id(100 + i), heading: 'other' as const, question: null, text: `Fact ${i}: ${'x'.repeat(190)}` })),
      payText: 'Fixed pay is 4.5 LPA.',
      payItemId: id(91),
      website: 'https://www.example-hiring.test',
    };
    for (const withAnswers of [false, true]) {
      const r = recorder();
      await proposeChatReply(christy('What is the salary?', {
        knowledge: longest,
        ...(withAnswers ? { approvedAnswers: [{ question: 'Is there a cafeteria?', answer: 'Yes, lunch is served.' }] } : {}),
      }), { runner: r.runner });
      expect(r.seen[0].system).toBe(chatSystemPromptFor(withAnswers));
      expect((r.seen[0].system ?? '').length).toBeLessThanOrEqual(4000);
    }
    const l = recorder();
    await proposeLexyReply(lexy('What is the salary?', { knowledge: longest }), { runner: l.runner });
    expect(l.seen[0].system).toBe(LEXY_SYSTEM_PROMPT);
    expect(LEXY_SYSTEM_PROMPT.length).toBeLessThanOrEqual(4000);
    expect(chatSystemPromptFor(true).length).toBeLessThanOrEqual(4000);
  });

  it('the rule constants are under 500 characters and pinned word for word', () => {
    expect(KNOWLEDGE_RULE_CHRISTY).toBe('Facts from the hiring team are in "knowledge". When the candidate asks about one, answer from it as written (you may translate it, never add to it). For what it says it wins over rules 4, 5 and 9, but the call facts and "call_status" win over it on how and when you call. Where it and "job" differ, use only "knowledge" and do not mention the other. Never promise anything from it.');
    expect(KNOWLEDGE_RULE_LEXY).toBe('Facts from the hiring team are in "knowledge". Use them like "approved_answers": as written (you may translate them), never add to them. Your "facts" win over them on booking, joining, moving or cancelling the interview. Where they and "job" differ, use only "knowledge" and do not mention the other. Never promise anything from them.');
    expect(KNOWLEDGE_PAY_NOTE).toBe('Pay question: the system sends the approved pay line right after your words. Do not mention pay, money or any amount yourself, and do not say anything will be shared later or on a call; answer only the other parts of the message in the candidate\'s language and script, or leave "reply" empty.');
    expect(WEBSITE_RULE).toBe('For our official website, a link to check us, or when the candidate asks whether we are real, use action "website", also when the same message asks something else (answer that part in "reply"): the system sends the official address after your words. Never write a web address yourself.');
    expect(LEXY_BOOKING_GENUINE_FACT).toBe('The booking link in your messages is the official Interview Kickstart booking page. It runs on HIKU, the hiring platform Interview Kickstart uses, so its address differs from the company website.');
    for (const c of [KNOWLEDGE_RULE_CHRISTY, KNOWLEDGE_RULE_LEXY, KNOWLEDGE_PAY_NOTE, WEBSITE_RULE, LEXY_BOOKING_GENUINE_FACT]) expect(c.length).toBeLessThan(500);
  });

  it('website adds website_rule and the website action, and Lexy\'s genuine booking fact', () => {
    const site: TurnKnowledge = { ...EMPTY, website: 'https://www.example-hiring.test' };
    const c = JSON.parse(buildChatUserPrompt(christy('Is this company real?', { knowledge: site })) as string);
    expect(c.website_rule).toBe(WEBSITE_RULE);
    expect(c.actions[c.actions.length - 1]).toBe('website');
    expect(c).not.toHaveProperty('knowledge');
    // The address itself never reaches the model: code writes it.
    expect(JSON.stringify(c)).not.toContain('example-hiring');
    const withTap = JSON.parse(buildChatUserPrompt(christy('Is this company real?', { knowledge: site, tap: true })) as string);
    expect(withTap.actions.slice(-2)).toEqual(['now', 'website']);
    const l = JSON.parse(buildLexyUserPrompt(lexy('Is this real?', { knowledge: site })) as string);
    expect(l.website_rule).toBe(WEBSITE_RULE);
    expect(l.facts).toEqual([...LEXY_FACTS, LEXY_BOOKING_GENUINE_FACT]);
    expect(l.actions[l.actions.length - 1]).toBe('website');
    expect(JSON.stringify(l)).not.toContain('example-hiring');
    // Booked: the link action is gone, website is still last.
    const booked = JSON.parse(buildLexyUserPrompt(lexy('Is this real?', { knowledge: site, inviteStatus: 'booked' })) as string);
    expect(booked.actions).toEqual(['reply', 'unknown', 'stop', 'website']);
  });

  it('prompt versions: -k1 only when knowledge was sent', async () => {
    expect(chatPromptVersionFor(false)).toBe('wa-chat-8');
    expect(chatPromptVersionFor(true)).toBe('wa-chat-8-tap3');
    expect(chatPromptVersionFor(false, true)).toBe('wa-chat-8-k1');
    expect(chatPromptVersionFor(true, true)).toBe('wa-chat-8-tap3-k1');
    expect(lexyPromptVersionFor()).toBe('wa-lexy-8');
    expect(lexyPromptVersionFor(true)).toBe('wa-lexy-8-k1');
    const versionOf = async (k: TurnKnowledge, latest: string, bot: 'christy' | 'lexy') => {
      let t: KnowledgeTrace | null = null;
      const r = recorder();
      if (bot === 'christy') await proposeChatReply(christy(latest, { knowledge: k }), { runner: r.runner, trace: (x) => { t = x; } });
      else await proposeLexyReply(lexy(latest, { knowledge: k }), { runner: r.runner, trace: (x) => { t = x; } });
      return (t as KnowledgeTrace | null)?.promptVersion;
    };
    expect(await versionOf(EMPTY, 'Where is the office?', 'christy')).toBe('wa-chat-8');
    expect(await versionOf(PAY_ONLY, 'Where is the office?', 'christy')).toBe('wa-chat-8');
    expect(await versionOf(PAY_ONLY, 'What is the salary?', 'christy')).toBe('wa-chat-8-k1');
    expect(await versionOf(ITEMS, 'Where is the office?', 'christy')).toBe('wa-chat-8-k1');
    expect(await versionOf(EMPTY, 'Where is the office?', 'lexy')).toBe('wa-lexy-8');
    expect(await versionOf(ITEMS, 'Where is the office?', 'lexy')).toBe('wa-lexy-8-k1');
  });

  it('quality round: Christy gets her items about the call and after it as approved answers (the rule that wins over rules 4, 5, 7 and 9)', async () => {
    const call: TurnKnowledge = {
      items: [
        { id: id(1), heading: 'location', question: null, text: 'The office is in HSR Layout, Bengaluru, near the metro.' },
        { id: id(3), heading: 'the_call', question: null, text: 'The phone call takes about 10 minutes. It covers your work experience and when you can join.' },
        { id: id(4), heading: 'after', question: 'What happens after the call?', text: 'After the call, the hiring team listens to the recording and decides the next step.' },
      ],
      payText: null, payItemId: null, website: null,
    };
    const r = recorder({ action: 'reply', reply: 'The phone call takes about 10 minutes. It covers your work experience and when you can join.' });
    let t: KnowledgeTrace | null = null;
    const out = await proposeChatReply(christy('How long will the call be?', { knowledge: call }), { runner: r.runner, trace: (x) => { t = x; } });
    const u = JSON.parse(r.seen[0].prompt);
    expect(u.knowledge).toEqual([{ heading: 'Location and office', text: 'The office is in HSR Layout, Bengaluru, near the metro.' }]);
    expect(u.knowledge_rule).toBe(KNOWLEDGE_RULE_CHRISTY);
    expect(u.approved_answers).toEqual([
      { question: CHRISTY_KNOWLEDGE_NOTE_QUESTIONS.the_call, answer: call.items[1]!.text },
      { question: 'What happens after the call?', answer: call.items[2]!.text },
    ]);
    // The system prompt is the one with the approved-answers rule (unchanged text, under the cap).
    expect(r.seen[0].system).toBe(chatSystemPromptFor(true));
    expect((t as KnowledgeTrace | null)?.promptVersion).toBe('wa-chat-8-k1');
    expect((t as KnowledgeTrace | null)?.itemIds).toEqual([id(1), id(3), id(4)]);
    // The call length the item states passes the filter, also on a turn with Call me now (its length, not a wait).
    expect(out).toEqual({ kind: 'reply', text: 'The phone call takes about 10 minutes. It covers your work experience and when you can join.' });
    const tap = await proposeChatReply(christy('How long will the call be?', { knowledge: call, tap: true }), { runner: recorder({ action: 'reply', reply: 'The call takes about 10 minutes.' }).runner });
    expect(tap).toEqual({ kind: 'reply', text: 'The call takes about 10 minutes.' });
    // A wait is still refused on a tap turn, and a length no item states is still refused.
    const wait = await proposeChatReply(christy('When will you call?', { knowledge: call, tap: true }), { runner: recorder({ action: 'reply', reply: 'Please wait, I will call after about 10 minutes.' }).runner });
    expect(wait.kind === 'reply' && wait.text.includes('10 minutes')).toBe(false);
    const other = await proposeChatReply(christy('How long will the call be?', { knowledge: call }), { runner: recorder({ action: 'reply', reply: 'The call takes about 25 minutes.' }).runner });
    expect(other.kind === 'reply' && other.text.includes('25')).toBe(false);
    // Knowledge is never a money source, also as an approved answer: the real answers (none here) stay the only one.
    const money: TurnKnowledge = { ...call, items: [{ id: id(5), heading: 'after', question: null, text: 'After the call the hiring team decides the next step.' }] };
    const m = await proposeChatReply(christy('How long will the call be?', { knowledge: money }), { runner: recorder({ action: 'reply', reply: 'The role pays 4 LPA.' }).runner });
    expect(m.kind === 'reply' && m.text.includes('LPA')).toBe(false);
    // Real approved answers come first, then knowledge's; the system prompt is the same either way.
    const both = recorder();
    await proposeChatReply(christy('How long will the call be?', { knowledge: call, approvedAnswers: [{ question: 'Is there a fee?', answer: 'There is no fee.' }] }), { runner: both.runner });
    expect(JSON.parse(both.seen[0].prompt).approved_answers.map((a: { question: string }) => a.question)).toEqual(['Is there a fee?', CHRISTY_KNOWLEDGE_NOTE_QUESTIONS.the_call, 'What happens after the call?']);
    // Lexy keeps every item under "knowledge" (her rule 3 already names approved answers).
    const l = recorder();
    await proposeLexyReply(lexy('What happens after the interview?', { knowledge: call }), { runner: l.runner });
    expect(JSON.parse(l.seen[0].prompt).knowledge.length).toBe(3);
    expect(JSON.parse(l.seen[0].prompt).approved_answers).toEqual([]);
  });

  it('pay items never reach the model', async () => {
    // The read's pay item (is_pay) never becomes a model item; on a pay question only the note goes.
    const k = turnKnowledgeFrom({
      status: 'ok', enabled: true, pay_allowed: true, website: null,
      items: [
        { id: id(5), heading: 'pay', kind: 'note', question: null, text: 'Fixed pay is 4.5 LPA plus incentives.', is_pay: true },
        { id: id(6), heading: 'location', kind: 'note', question: null, text: 'The office is in HSR Layout.', is_pay: false },
      ],
    });
    expect(k?.items.map((i) => i.id)).toEqual([id(6)]);
    expect(k?.payText).toBe('Fixed pay is 4.5 LPA plus incentives.');
    for (const latest of ['What is the salary?', 'salary kitna milega?']) {
      const c = recorder();
      await proposeChatReply(christy(latest, { knowledge: k }), { runner: c.runner });
      const l = recorder();
      await proposeLexyReply(lexy(latest, { knowledge: k }), { runner: l.runner });
      for (const prompt of [c.seen[0].prompt, l.seen[0].prompt]) {
        expect(prompt).not.toContain('4.5');
        expect(prompt).not.toContain('LPA');
        const notes = JSON.parse(prompt).notes as string[];
        expect(notes).toContain(KNOWLEDGE_PAY_NOTE);
        expect(notes).not.toContain(PAY_NOTE);
      }
    }
    // Pay not allowed: the pay item is not used and today's pay note goes.
    const off = turnKnowledgeFrom({
      status: 'ok', enabled: true, pay_allowed: false, website: null,
      items: [{ id: id(5), heading: 'pay', kind: 'note', question: null, text: 'Fixed pay is 4.5 LPA.', is_pay: true }],
    });
    expect(off).toBeUndefined();
  });
});
