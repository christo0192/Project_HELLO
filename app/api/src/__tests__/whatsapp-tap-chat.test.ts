/**
 * M053 "Call me now" in Christy's DeepSeek chat (rulings R-1). Pins:
 * - switch off (no `tap`, `tap: false`, the worker's tapEnabled off, a store without `tapOfferable`, an
 *   offerable answer of false or a thrown read): the system prompt, the user prompt, the actions, the
 *   call status, the button names, every proposal result and every settle call are byte for byte the
 *   code before M053 (a sha256 of the whole matrix, computed from that code at dfdc79417);
 * - with `tap`: TAP_RULE appended (prompt version wa-chat-7-tap3 since FX-14, at most 4,000 characters), `now` is an
 *   action, a `now` proposal is `offer_now` (never a state change), on an open cold question it is
 *   today's Yes confirmation; replies stay plain text;
 * - the worker: a normal reply with tap on still settles through chatSettle as plain text and never calls
 *   chatSettleTap; only `offer_now` calls chatSettleTap, with the offer in the candidate's language; a
 *   store without chatSettleTap (or 0230 not applied) settles the same words as a plain reply.
 * Every person, job and message is invented.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as chatModule from '../integrations/whatsapp/chat.js';
import * as workerModule from '../integrations/whatsapp/chat-worker.js';
import {
  APPROVED_ANSWERS_RULE,
  CHAT_PROMPT_VERSION,
  CHAT_SYSTEM_PROMPT,
  TAP_RULE,
  buildChatUserPrompt,
  buttonLabelsFor,
  callStatusFor,
  chatPromptVersionFor,
  chatSystemPromptFor,
  filterReply,
  proposeChatReply,
  type ChatInput,
} from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import {
  BUTTON_CALL_ME_NOW,
  REPLY_CALL_SOON_HINDI,
  REPLY_CALL_SOON_HINGLISH,
  REPLY_TAP_OFFER,
  REPLY_TAP_OFFER_HINDI,
  REPLY_TAP_GAP,
  REPLY_TAP_GAP_HINGLISH,
  REPLY_TAP_GAP_HINDI,
  REPLY_TAP_JUST_WORDS_HINDI,
  REPLY_TAP_JUST_WORDS_HINGLISH,
  REPLY_TAP_OFFER_HINGLISH,
  REPLY_TAP_SOON,
  tapOfferText,
} from '../integrations/whatsapp/texts.js';
import type { ClaimedChat, Json, WhatsappStore } from '../integrations/whatsapp/store.js';

// ── The "switch off" matrix (M053): every output of chat.ts and chat-worker.ts a tap could change. ──
type ChatMod = typeof import('../integrations/whatsapp/chat.js');
type WorkerMod = typeof import('../integrations/whatsapp/chat-worker.js');

const M_LANES = ['warm', 'cold'] as const;
const M_STATES = ['notice_sent', 'notice_failed', 'notice_skipped', 'deferred', 'asked', 'yes', 'late_yes', 'no', 'none'];
const M_SAYS = ['where is the office?', 'when will you call?', 'call me now', 'abhi free hoon', 'is it a long call? I am free now', 'kya ye remote hai?'];
const M_ANSWERS: ReadonlyArray<Record<string, string>> = [
  { action: 'reply', reply: 'It is in our Pune office.' },
  { action: 'reply', reply: "I'll call you in 5 minutes. Tap Call me now." },
  { action: 'now', reply: '' },
  { action: 'yes', reply: '' },
  { action: 'tomorrow', reply: '' },
  { action: 'handoff', reply: 'I do not have that detail.' },
  { action: 'stop', reply: '' },
];
const M_JD = 'Inside Sales Associate in our Pune office, Monday to Friday.';

function mInput(lane: 'warm' | 'cold', state: string, say: string, extra: Record<string, unknown> = {}) {
  return {
    job: { title: 'Inside Sales Associate', description: M_JD },
    lane,
    state,
    allowed: lane === 'cold' && state === 'asked' ? ['yes', 'no', 'stop'] : ['tomorrow', 'no', 'stop'],
    hours: { open: '09:00', close: '21:00' },
    chat: [
      { from: 'christy' as const, text: 'Hi {name}, this is Christy from Interview Kickstart.' },
      { from: 'candidate' as const, text: say },
    ],
    ...extra,
  };
}

async function offMatrix(chat: ChatMod, worker: WorkerMod, extra: Record<string, unknown>, workerExtra: Record<string, unknown>, storeExtra: Record<string, unknown>): Promise<string> {
  const out: unknown[] = [];
  out.push(chat.CHAT_SYSTEM_PROMPT, chat.chatSystemPromptFor(false), chat.chatSystemPromptFor(true), chat.CHAT_PROMPT_VERSION);
  for (const lane of M_LANES) {
    for (const state of M_STATES) {
      out.push([lane, state, chat.callStatusFor(lane, state), chat.buttonLabelsFor(lane, state), chat.mayPromiseCall(lane, state)]);
      for (const say of M_SAYS) {
        out.push(chat.buildChatUserPrompt(mInput(lane, state, say, extra) as never));
        out.push(chat.buildChatUserPrompt(mInput(lane, state, say, { ...extra, approvedAnswers: [{ question: 'Is it remote?', answer: 'No, Pune office.' }] }) as never));
      }
    }
  }
  for (const lane of M_LANES) {
    for (const state of ['asked', 'yes', 'notice_sent', 'deferred']) {
      for (const say of M_SAYS) {
        for (const answer of M_ANSWERS) {
          const seen: unknown[] = [];
          const runner = { runDeepseek: async (prompt: string, opts?: { system?: string }) => { seen.push([prompt, opts?.system]); return JSON.stringify(answer); } };
          const result = await chat.proposeChatReply(mInput(lane, state, say, extra) as never, { runner });
          out.push([lane, state, say, answer, result, seen]);
        }
      }
    }
  }
  // The worker: one tick per model answer, everything it settles.
  for (const answer of M_ANSWERS) {
    for (const lane of M_LANES) {
      const settles: unknown[] = [];
      const store = {
        chatClaim: async () => ({ status: 'ok', items: [{
          thread_id: '00000000-0000-4000-8000-0000000000a1', lane, state: lane === 'cold' ? 'yes' : 'notice_sent',
          claimed_at: '2026-12-22T05:00:00.000Z', job_title: 'Inside Sales Associate', job_description: M_JD, deferrals_left: 2,
          chat: [{ from: 'candidate', kind: 'text', text: 'abhi free hoon, call karo' }],
        }] }),
        chatSettle: async (...args: unknown[]) => { settles.push(['settle', ...args]); return { status: 'ok', sent: 'chat' }; },
        ...storeExtra,
      };
      const runner = { runDeepseek: async () => JSON.stringify(answer) };
      const r = await worker.runChatTick({ store: store as never, dailyTurns: 300, chatDeps: { runner }, clock: () => new Date('2026-12-22T05:00:01.000Z'), ...workerExtra } as never);
      out.push([answer, lane, r, settles]);
    }
  }
  return JSON.stringify(out);
}

/**
 * sha256 of offMatrix(...) with Call me now off. Was the chat before M053 (dfdc79417, d6eedf10...); re-pinned for the
 * WhatsApp simulation fixes of 2026-12-22, which change the switched-off chat on purpose (the prompt's no-detail
 * action is "unknown", the reply filters, the no-detail line), and again for the review of #680 (a model yes with no
 * words is main's answer unless the candidate asked for the call now; a no-detail answer is always listed for staff).
 * Every tap-off variant below must still equal it.
 */
const BEFORE_M053 = '12a272dbbc13622610039561eb901eec92759bad1ae15a3cf07a76b80a58697e';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('switch off: byte for byte the chat before M053', () => {
  it('no tap anywhere: the same prompts, actions, call status, labels, results and settles', async () => {
    expect(sha(await offMatrix(chatModule, workerModule, {}, {}, {}))).toBe(BEFORE_M053);
  });
  it('tap: false on the input and tapEnabled false on the worker (even with tap methods on the store)', async () => {
    const store = { tapOfferable: async () => true, chatSettleTap: async () => ({ status: 'ok', sent: 'chat_tap', tap: true }) };
    expect(sha(await offMatrix(chatModule, workerModule, { tap: false }, { tapEnabled: false }, store))).toBe(BEFORE_M053);
  });
  it('tapEnabled on but nothing offerable: no method, false, or a thrown read', async () => {
    expect(sha(await offMatrix(chatModule, workerModule, {}, { tapEnabled: true }, {}))).toBe(BEFORE_M053);
    expect(sha(await offMatrix(chatModule, workerModule, {}, { tapEnabled: true }, { tapOfferable: async () => false }))).toBe(BEFORE_M053);
    const thrown = { tapOfferable: async () => { throw new Error('down'); } };
    expect(sha(await offMatrix(chatModule, workerModule, {}, { tapEnabled: true }, thrown))).toBe(BEFORE_M053);
  });
  it('CONTROL: the matrix sees a tap (it is not blind)', async () => {
    expect(sha(await offMatrix(chatModule, workerModule, { tap: true }, {}, {}))).not.toBe(BEFORE_M053);
  });
  it('the exported pieces without tap equal the base ones', () => {
    expect(chatSystemPromptFor(false)).toBe(CHAT_SYSTEM_PROMPT);
    expect(chatSystemPromptFor(true)).toBe(`${CHAT_SYSTEM_PROMPT}\n${APPROVED_ANSWERS_RULE}`);
    expect(callStatusFor('warm', 'notice_sent')).toBe('You will call shortly, within calling hours.');
    expect(callStatusFor('cold', 'yes')).toBe('The candidate said yes. You will call soon, within calling hours.');
    expect(callStatusFor('warm', 'notice_sent', false)).toBe(callStatusFor('warm', 'notice_sent'));
    expect(buttonLabelsFor('warm', 'notice_sent')).toEqual(['Call me tomorrow', "Don't call me"]);
    expect(buttonLabelsFor('cold', 'asked', false)).toEqual(buttonLabelsFor('cold', 'asked'));
    expect(CHAT_SYSTEM_PROMPT).not.toContain('Call me now');
    expect(CHAT_PROMPT_VERSION).toBe('wa-chat-8');
    expect(chatPromptVersionFor(false)).toBe('wa-chat-8');
  });
});

function input(say: string, over: Partial<ChatInput> = {}): ChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: M_JD },
    lane: 'warm',
    state: 'notice_sent',
    allowed: ['tomorrow', 'no', 'stop'],
    hours: { open: '09:00', close: '21:00' },
    chat: [{ from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: say }],
    tap: true,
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

describe('tap on: the prompt', () => {
  it('the system prompt is unchanged (3,997 of 4,000 characters with answers); the rule goes in the user message', async () => {
    expect(chatSystemPromptFor(true).length).toBeLessThanOrEqual(4000);
    expect(chatSystemPromptFor(true).length + 1 + TAP_RULE.length).toBeGreaterThan(4000);
    const seen: Array<{ prompt: string; system: unknown }> = [];
    await proposeChatReply(input('where is the office?', { approvedAnswers: [{ question: 'Is it remote?', answer: 'No, Pune office.' }] }), {
      runner: runner({ action: 'reply', reply: 'It is in our Pune office.' }, seen),
    });
    expect(seen[0].system).toBe(chatSystemPromptFor(true));
    expect(JSON.parse(seen[0].prompt).call_now).toBe(TAP_RULE);
  });
  it('version wa-chat-8-tap3 with tap (FX-14 changed the rule; the base moved to wa-chat-8 in the 2026-12-22 fixes)', () => {
    expect(chatPromptVersionFor(true)).toBe('wa-chat-8-tap3');
    expect(chatPromptVersionFor(false)).toBe(CHAT_PROMPT_VERSION);
  });
  it('the rule: button or typed words, not in every message, action now, never a number of minutes or hours', () => {
    expect(TAP_RULE).toContain('tap Call me now or simply type "call me now"');
    expect(TAP_RULE).toMatch(/never in every message/);
    expect(TAP_RULE).toMatch(/action "now"/);
    expect(TAP_RULE).toMatch(/Never give a number of minutes or hours/);
    // FX-14: no number of minutes or hours anywhere in the note, in digits or in words, and no automatic time
    expect(TAP_RULE).not.toMatch(/\d+\s*(?:minutes?|mins?|hours?|hrs?)/i);
    expect([...TAP_RULE.matchAll(/\d+/g)].map((m) => m[0])).toEqual(['12']);   // only "rule 12"
    expect(TAP_RULE).not.toMatch(/\b(?:an?|one|two|three|few|couple of|ten|fifteen|thirty)\s+(?:minutes?|mins?|hours?|hrs?)\b/i);
    expect(TAP_RULE).not.toMatch(/automatic/i);
  });
  it('FX-14: she never promises to wait for the candidate\'s word; true for every offerable thread', () => {
    expect(TAP_RULE).toContain('Never say or imply that you will wait for the candidate to tell you when they are free: you will call '
      + 'them within calling hours whether or not they tap, unless they choose Call me tomorrow or Don\'t call me.');
  });
  it('the model sees the rule, now among the actions, Call me now among the buttons, and a call status with no time', async () => {
    const seen: Array<{ prompt: string; system: unknown }> = [];
    await proposeChatReply(input('where is the office?'), { runner: runner({ action: 'reply', reply: 'It is in our Pune office.' }, seen) });
    expect(seen[0].system).toBe(CHAT_SYSTEM_PROMPT);
    const user = JSON.parse(seen[0].prompt);
    expect(user.actions).toEqual(['reply', 'unknown', 'no', 'stop', 'tomorrow', 'now']);
    expect(user.call_now).toBe(TAP_RULE);
    expect(user.buttons).toEqual([BUTTON_CALL_ME_NOW, 'Call me tomorrow', "Don't call me"]);
    expect(user.call_status).toMatch(/Call me now/);
    expect(user.call_status).not.toMatch(/\d|shortly|minute|\b(?:an?|one|two)\s+hours?\b/);
  });
  it('cold after yes: Call me now named; cold open question and closed states keep today\'s status', () => {
    expect(callStatusFor('cold', 'yes', true)).toMatch(/said yes[^]*Call me now/);
    expect(callStatusFor('cold', 'asked', true)).toBe(callStatusFor('cold', 'asked'));
    expect(callStatusFor('warm', 'deferred', true)).toBe(callStatusFor('warm', 'deferred'));
    expect(callStatusFor('cold', 'no', true)).toBe(callStatusFor('cold', 'no'));
  });
  it('the re-ask for an unanswered job question offers neither yes nor now', async () => {
    const seen: Array<{ prompt: string; system: unknown }> = [];
    let n = 0;
    const r = {
      runDeepseek: async (prompt: string, opts?: { system?: unknown }) => {
        seen.push({ prompt, system: opts?.system });
        n += 1;
        return JSON.stringify(n === 1 ? { action: 'now', reply: '' } : { action: 'reply', reply: 'It is in our Pune office.' });
      },
    };
    const result = await proposeChatReply(input('kya office Pune mein hai?'), { runner: r });
    expect(seen).toHaveLength(2);
    expect(JSON.parse(seen[1].prompt).actions).not.toContain('now');
    expect(JSON.parse(seen[1].prompt)).not.toHaveProperty('call_now');
    expect(result).toEqual({ kind: 'reply', text: 'It is in our Pune office.' });
  });
});

describe('tap on: the results', () => {
  it('a now proposal is offer_now, never a state change', async () => {
    for (const say of ["I'm free now, can you call?", 'abhi free hoon', 'call me now please']) {
      // FX-2: her own checked words ride along, for the gap where the button cannot go
      expect(await proposeChatReply(input(say), { runner: runner({ action: 'now', reply: 'Sure!' }) })).toEqual({ kind: 'offer_now', text: 'Sure!' });
    }
    expect(await proposeChatReply(input('abhi call karo', { lane: 'cold', state: 'yes', allowed: ['tomorrow', 'no', 'stop'] }), {
      runner: runner({ action: 'now', reply: '' }),
    })).toEqual({ kind: 'offer_now' });
  });
  it('on an open cold question a now proposal is today\'s Yes confirmation (the Yes tap is the fast lane)', async () => {
    const result = await proposeChatReply(input('call me now', { lane: 'cold', state: 'asked', allowed: ['yes', 'no', 'stop'] }), {
      runner: runner({ action: 'now', reply: '' }),
    });
    expect(result).toEqual({ kind: 'confirm', action: 'yes' });
  });
  it('without tap a now answer is the bad-action fallback, as before', async () => {
    const result = await proposeChatReply(input('call me now', { tap: undefined }), { runner: runner({ action: 'now', reply: '' }) });
    expect(result).toEqual({ kind: 'fallback', code: 'model_bad_action' });
  });
  it('a reply stays a plain reply with tap on (her checked words; Call me now in bold when she names it)', async () => {
    const result = await proposeChatReply(input('is it a long call?'), {
      runner: runner({ action: 'reply', reply: "It's a short phone screening. Tap Call me now whenever you're free." }),
    });
    expect(result).toEqual({ kind: 'reply', text: "It's a short phone screening. Tap *Call me now* whenever you're free." });
  });
  it('N70: an AI question gets the honest answer together with the offer', async () => {
    const result = await proposeChatReply(input('are you a bot? call me now'), { runner: runner({ action: 'now', reply: '' }) });
    expect(result).toEqual({ kind: 'offer_now', ai: true });
  });
  it('the reply filter still refuses a number of minutes from the model', async () => {
    const result = await proposeChatReply(input('when?'), { runner: runner({ action: 'reply', reply: "I'll call you in 2 minutes." }) });
    expect(result.kind).not.toBe('reply');
  });
});

describe('FX-14: no number of minutes or hours on a tap turn (review2 blocker 1)', () => {
  const HOURS = { open: '09:00', close: '21:00' };
  const TIMED = [
    "If you don't tap, I'll still call you about 2 hours after my message, within calling hours.",
    "No worries, I'll call you about 2 hours after my first message.",
    "I'll call you around two hours after my message.",
    'Main 2 ghante baad call karungi.',
    'मैं दो घंटे बाद कॉल करूँगी।',
    'Give me a few minutes and I will ring you.',
  ];
  it('refused on a tap turn, cold Yes and warm notice alike', () => {
    for (const ctx of [{ lane: 'cold' as const, state: 'yes', tap: true }, { lane: 'warm' as const, state: 'notice_sent', tap: true }]) {
      for (const text of TIMED) expect([text, filterReply(text, HOURS, M_JD, ctx)]).toEqual([text, 'filter_time']);
    }
  });
  it('switched off (no tap in the context): the filter answers exactly as before', () => {
    // these passed before M053 and still do without tap (OFF unchanged); "in about 2 hours" was always refused
    expect(filterReply(TIMED[0], HOURS, M_JD, { lane: 'cold', state: 'yes' })).toBeNull();
    expect(filterReply(TIMED[1], HOURS, M_JD, { lane: 'warm', state: 'notice_sent' })).toBeNull();
    expect(filterReply("I'll call you in about 2 hours.", HOURS, M_JD, { lane: 'warm', state: 'notice_sent' })).toBe('filter_time');
  });
  it('on a tap turn a length the job description states still passes when it is not about the call', () => {
    const jd = 'Inside Sales Associate. The shift is 9 hours, Monday to Friday.';
    expect(filterReply('The shift is 9 hours, Monday to Friday.', HOURS, jd, { lane: 'warm', state: 'notice_sent', tap: true })).toBeNull();
    expect(filterReply("I'll call you 9 hours after my message.", HOURS, jd, { lane: 'warm', state: 'notice_sent', tap: true })).toBe('filter_time');
    expect(filterReply('You will call them within calling hours.', HOURS, jd, { lane: 'warm', state: 'notice_sent', tap: true })).toBeNull();
  });
  it('a cold Yes on a tap turn: the model\'s "about 2 hours" sentence never goes out', async () => {
    const say = 'ok but when exactly?';
    for (const over of [{ lane: 'cold' as const, state: 'yes', allowed: ['tomorrow', 'no', 'stop'] as ChatInput['allowed'] }, {}]) {
      const result = await proposeChatReply(input(say, over), {
        runner: runner({ action: 'reply', reply: "Sure. If you don't tap, I'll still call you about 2 hours after my message, within calling hours." }),
      });
      expect(JSON.stringify(result)).not.toMatch(/hours? after/);
      expect(result).toEqual({ kind: 'reply', text: 'Sure.' });
    }
  });
});

// ── The worker ─────────────────────────────────────────────────────────────

const ITEM: ClaimedChat = {
  thread_id: '00000000-0000-4000-8000-0000000000b1',
  lane: 'warm',
  state: 'notice_sent',
  claimed_at: '2026-12-22T05:00:00.000Z',
  job_title: 'Inside Sales Associate',
  job_description: M_JD,
  deferrals_left: 2,
  chat: [{ from: 'candidate', kind: 'text', text: 'free now' }],
};

function store(over: Partial<Record<string, unknown>> = {}, said = 'free now'): WhatsappStore & Record<string, ReturnType<typeof vi.fn>> {
  return {
    chatClaim: vi.fn(async () => ({ status: 'ok', items: [{ ...ITEM, chat: [{ from: 'candidate', kind: 'text', text: said }] }] })),
    chatSettle: vi.fn(async () => ({ status: 'ok', sent: 'chat' })),
    tapOfferable: vi.fn(async () => true),
    chatSettleTap: vi.fn(async () => ({ status: 'ok', sent: 'chat', tap: true })),
    ...over,
  } as unknown as WhatsappStore & Record<string, ReturnType<typeof vi.fn>>;
}

const CLOCK = () => new Date('2026-12-22T05:00:01.000Z');
const NOW_ISO = '2026-12-22T05:00:01.000Z';

describe('tap on: the worker', () => {
  it('asks tapOfferable per thread and passes tap into the chat input', async () => {
    const s = store();
    const propose = vi.fn(async () => ({ kind: 'reply' as const, text: 'Sure.' }));
    await runChatTick({ store: s, dailyTurns: 300, propose, tapEnabled: true, clock: CLOCK });
    expect(s.tapOfferable).toHaveBeenCalledWith(ITEM.thread_id, NOW_ISO);
    expect((propose.mock.calls[0] as unknown as [ChatInput])[0].tap).toBe(true);
  });
  it('switch off: tapOfferable is never asked and the input has no tap', async () => {
    const s = store();
    const propose = vi.fn(async () => ({ kind: 'reply' as const, text: 'Sure.' }));
    await runChatTick({ store: s, dailyTurns: 300, propose, clock: CLOCK });
    expect(s.tapOfferable).not.toHaveBeenCalled();
    expect((propose.mock.calls[0] as unknown as [ChatInput])[0]).not.toHaveProperty('tap');
  });
  it('not offerable: the input has no tap', async () => {
    const s = store({ tapOfferable: vi.fn(async () => false) });
    const propose = vi.fn(async () => ({ kind: 'reply' as const, text: 'Sure.' }));
    await runChatTick({ store: s, dailyTurns: 300, propose, tapEnabled: true, clock: CLOCK });
    expect((propose.mock.calls[0] as unknown as [ChatInput])[0]).not.toHaveProperty('tap');
  });
  it('a normal reply with tap on settles through chatSettle as plain text; chatSettleTap is not called', async () => {
    const s = store();
    const r = await runChatTick({
      store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
      propose: vi.fn(async () => ({ kind: 'reply' as const, text: 'It is in our Pune office.' })),
    });
    expect(s.chatSettle).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', 'It is in our Pune office.', null, NOW_ISO);
    expect(s.chatSettleTap).not.toHaveBeenCalled();
    expect(r.outcomes).toEqual({ chat: 1 });
  });
  it('a handoff, a confirmation and a fallback with tap on settle exactly as before', async () => {
    for (const proposal of [
      { kind: 'handoff' as const, text: 'I do not have that detail.' },
      { kind: 'confirm' as const, action: 'tomorrow' as const },
      { kind: 'fallback' as const, code: 'model_timeout' },
    ]) {
      const on = store();
      const off = store();
      await runChatTick({ store: on, dailyTurns: 300, tapEnabled: true, clock: CLOCK, propose: vi.fn(async () => proposal) });
      await runChatTick({ store: off, dailyTurns: 300, clock: CLOCK, propose: vi.fn(async () => proposal) });
      expect((on.chatSettle as unknown as ReturnType<typeof vi.fn>).mock.calls).toEqual((off.chatSettle as unknown as ReturnType<typeof vi.fn>).mock.calls);
      expect(on.chatSettleTap).not.toHaveBeenCalled();
    }
  });
  it('offer_now: chatSettleTap with the fixed offer in the candidate\'s language (English, Hinglish, Hindi)', async () => {
    for (const [said, text] of [
      ["I'm free now, can you call?", REPLY_TAP_OFFER],
      // chatLanguageOf: two Hinglish words (abhi, na) make Hinglish.
      ['abhi free hoon, call kar lo na', REPLY_TAP_OFFER_HINGLISH],
      ['मैं अभी फ्री हूँ, कॉल कर दीजिए', REPLY_TAP_OFFER_HINDI],
    ] as const) {
      const s = store({}, said);
      const r = await runChatTick({
        store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
        propose: vi.fn(async () => ({ kind: 'offer_now' as const })),
      });
      expect(s.chatSettleTap).toHaveBeenCalledTimes(1);
      expect(s.chatSettleTap).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', text, null, NOW_ISO);
      expect(s.chatSettle).not.toHaveBeenCalled();
      expect(r.outcomes).toEqual({ chat_tap: 1 });
    }
    expect(tapOfferText('en')).toBe(REPLY_TAP_OFFER);
  });
  it('FX-2: inside the 30-minute gap (no_offer) her own words go as plain chat, never the offer without its button', async () => {
    const s = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'no_offer', reason: 'gap', tap: false })) });
    const r = await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
      propose: vi.fn(async () => ({ kind: 'offer_now' as const, text: 'Sure, happy to help with that.' })) });
    expect(s.chatSettle).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', 'Sure, happy to help with that.', null, NOW_ISO);
    expect(r.outcomes).toEqual({ chat: 1 });
  });
  it('FX-2: in the gap with no words (or words naming the button / a call this minute): the gap line, in her language', async () => {
    for (const [said, words, line] of [
      ['hello? can we do it now?', undefined, REPLY_TAP_GAP],
      ['hello? can we do it now?', 'Tap Call me now and I will ring you.', REPLY_TAP_GAP],
      ['hello? can we do it now?', 'Calling you now!', REPLY_TAP_GAP],
      // Simulation 2026-12-22 (problem 6): a message that itself asks for the call now gets the words that act on
      // their own, not "you can type call me now" (still no button named, FX-2).
      ['abhi free hoon, call kar lo na', undefined, REPLY_TAP_JUST_WORDS_HINGLISH],
      ['मैं अभी फ्री हूँ, कॉल कर दीजिए', undefined, REPLY_TAP_JUST_WORDS_HINDI],
      ['I am free right now', undefined, REPLY_TAP_GAP],
    ] as const) {
      const s = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'no_offer', reason: 'gap', tap: false })) }, said);
      await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
        propose: vi.fn(async () => (words === undefined ? { kind: 'offer_now' as const } : { kind: 'offer_now' as const, text: words })) });
      const sent = (vi.mocked(s.chatSettle).mock.calls[0] as unknown[])[3] as string;
      expect(sent).toBe(line);
      expect(sent).not.toMatch(/\btap\b|दबा/i);
      expect([REPLY_TAP_OFFER, REPLY_TAP_OFFER_HINGLISH, REPLY_TAP_OFFER_HINDI]).not.toContain(sent);
    }
  });
  it('FX-2: never the same text twice: after the gap line, the next one in the gap is a no-detail line, listed for staff', async () => {
    const s = store({
      chatClaim: vi.fn(async () => ({ status: 'ok', items: [{ ...ITEM, chat: [
        { from: 'christy', kind: 'text', text: REPLY_TAP_GAP },
        { from: 'candidate', kind: 'text', text: 'hello? now?' },
      ] }] })),
      chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'no_offer', reason: 'gap', tap: false })),
    });
    await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK, propose: vi.fn(async () => ({ kind: 'offer_now' as const })) });
    const call = vi.mocked(s.chatSettle).mock.calls[0] as unknown[];
    expect(call[3]).not.toBe(REPLY_TAP_GAP);
    expect(call[4]).toBe('handoff');
  });
  it('review2 m6: no_offer because the thread can no longer be offered (reason off): never the gap line', async () => {
    const s = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'no_offer', reason: 'off', tap: false })) });
    await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK, propose: vi.fn(async () => ({ kind: 'offer_now' as const })) });
    const call = vi.mocked(s.chatSettle).mock.calls[0] as unknown[];
    expect([REPLY_TAP_GAP, REPLY_TAP_GAP_HINGLISH, REPLY_TAP_GAP_HINDI]).not.toContain(call[3]);
    expect(call[4]).toBe('handoff');
    // her own checked words still go as plain chat
    const w = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'no_offer', reason: 'off', tap: false })) });
    await runChatTick({ store: w, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
      propose: vi.fn(async () => ({ kind: 'offer_now' as const, text: 'Sure, happy to help with that.' })) });
    expect(w.chatSettle).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', 'Sure, happy to help with that.', null, NOW_ISO);
  });
  it('0267: while no call can go out the model is told so; asked only when the thread is not offerable, and never fatal', async () => {
    const seen = async (over: Partial<WhatsappStore>) => {
      const s = store(over);
      const propose = vi.fn(async () => ({ kind: 'reply' as const, text: 'Sure.' }));
      await runChatTick({ store: s, dailyTurns: 300, propose, tapEnabled: true, clock: CLOCK });
      return (propose.mock.calls[0] as unknown as [ChatInput])[0];
    };
    const callsHeld = vi.fn(async () => true);
    expect((await seen({ tapOfferable: vi.fn(async () => false), callsHeld })).held).toBe(true);
    expect(callsHeld).toHaveBeenCalledWith(NOW_ISO);
    callsHeld.mockClear();
    expect(await seen({ callsHeld })).not.toHaveProperty('held');
    expect(callsHeld).not.toHaveBeenCalled();
    for (const read of [vi.fn(async () => false), vi.fn(async () => { throw new Error('read failed'); }), undefined]) {
      const input = await seen({ tapOfferable: vi.fn(async () => false), ...(read ? { callsHeld: read } : {}) });
      expect(input).not.toHaveProperty('held');
      expect(input.tapSwitch).toBe(true);
    }
    for (const [lane, state] of [['warm', 'notice_sent'], ['cold', 'yes']] as const) {
      expect(callStatusFor(lane, state, false, true)).toMatch(/You cannot call right now/);
      expect(callStatusFor(lane, state, false, true)).not.toMatch(/shortly|soon|tap/i);
    }
    for (const [lane, state] of [['warm', 'deferred'], ['cold', 'asked'], ['cold', 'no'], ['warm', 'call_done'], ['warm', 'none']] as const) {
      expect(callStatusFor(lane, state, false, true)).toBe(callStatusFor(lane, state));
    }
  });
  it('0267: only a hold on dialling in the way (reason held): what is true, never the offer, the gap line or a no-detail line', async () => {
    for (const [said, words, line] of [
      // asked for the call now: that is answered, whatever words of hers came with it
      ['ok call me now, I am free', 'Sure, happy to help with that.', REPLY_TAP_SOON],
      ['abhi free hoon, call kar lo na', undefined, REPLY_CALL_SOON_HINGLISH],
      ['मैं अभी फ्री हूँ, कॉल कर दीजिए', undefined, REPLY_CALL_SOON_HINDI],
      // the message of 2026-12-28 that got the offer under a halt
      ["But it's your calling time now. 9 am to 9 pm", 'Tap Call me now and I will ring you.', REPLY_TAP_SOON],
      // anything else: her checked words, and the true line when she has none that stand
      ['is it possible a bit earlier?', 'I will call you within calling hours.', 'I will call you within calling hours.'],
      ['is it possible a bit earlier?', "I can't call you right now, but I'll call you within calling hours.", "I can't call you right now, but I'll call you within calling hours."],
      ['is it possible a bit earlier?', "I can't call you right now. Tap Call me now later.", REPLY_TAP_SOON],
      ['is it possible a bit earlier?', 'Sure, I will call you right now.', REPLY_TAP_SOON],
      ['is it possible a bit earlier?', "I can't wait, I am calling you now.", REPLY_TAP_SOON],
      ['is it possible a bit earlier?', 'I was not able to call you earlier, calling now.', REPLY_TAP_SOON],
      ['is it possible a bit earlier?', 'Abhi call nahi ho payi, abhi karti hoon.', REPLY_TAP_SOON],
      ['is it possible a bit earlier?', "I can't call you now, but I'll call you within calling hours.", "I can't call you now, but I'll call you within calling hours."],
      ['is it possible a bit earlier?', undefined, REPLY_TAP_SOON],
    ] as const) {
      const s = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'no_offer', reason: 'held', tap: false })) }, said);
      await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
        propose: vi.fn(async () => (words === undefined ? { kind: 'offer_now' as const } : { kind: 'offer_now' as const, text: words })) });
      expect(s.chatSettle, said).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', line, null, NOW_ISO);
    }
    // said just before: her words go; without any, the line again to somebody who asks for the call again
    const again = () => store({
      chatClaim: vi.fn(async () => ({ status: 'ok', items: [{ ...ITEM, chat: [
        { from: 'christy', kind: 'text', text: REPLY_TAP_SOON },
        { from: 'candidate', kind: 'text', text: 'please call me now' },
      ] }] })),
      chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'no_offer', reason: 'held', tap: false })),
    });
    for (const [words, line] of [['I will call you within calling hours.', 'I will call you within calling hours.'], [undefined, REPLY_TAP_SOON]] as const) {
      const s = again();
      await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
        propose: vi.fn(async () => (words === undefined ? { kind: 'offer_now' as const } : { kind: 'offer_now' as const, text: words })) });
      expect(s.chatSettle).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', line, null, NOW_ISO);
    }
  });
  it('FX-11: the call already on its way (calling): no second message, never the offer or the gap line', async () => {
    for (const words of [undefined, 'Tap Call me now and I will ring you.', 'Calling you now!', 'Shall I call you now?']) {
      const s = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'calling', tap: false })) });
      const r = await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
        propose: vi.fn(async () => (words === undefined ? { kind: 'offer_now' as const } : { kind: 'offer_now' as const, text: words })) });
      expect(s.chatSettleTap).toHaveBeenCalledTimes(1);
      expect(s.chatSettle).not.toHaveBeenCalled();
      expect(r.outcomes).toEqual({ tap_calling_quiet: 1 });
    }
  });
  it('FX-11: the call already on its way, with her own checked words: those words only, plain', async () => {
    const s = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'calling', tap: false })) });
    const r = await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
      propose: vi.fn(async () => ({ kind: 'offer_now' as const, text: 'Sure, happy to help with that.' })) });
    expect(s.chatSettle).toHaveBeenCalledTimes(1);
    expect(s.chatSettle).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', 'Sure, happy to help with that.', null, NOW_ISO);
    const sent = vi.mocked(s.chatSettle).mock.calls.map((c) => (c as unknown[])[3]);
    expect(sent).not.toContain(REPLY_TAP_GAP);
    expect(sent).not.toContain(REPLY_TAP_OFFER);
    expect(r.outcomes).toEqual({ chat: 1 });
  });
  it('a store without chatSettleTap, or 0230 not applied: her words or the gap line through chatSettle, never the offer text', async () => {
    const missing = store({ chatSettleTap: undefined });
    await runChatTick({ store: missing, dailyTurns: 300, tapEnabled: true, clock: CLOCK, propose: vi.fn(async () => ({ kind: 'offer_now' as const })) });
    expect(missing.chatSettle).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', REPLY_TAP_GAP, null, NOW_ISO);

    const notDeployed = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'not_deployed' })) });
    const r = await runChatTick({ store: notDeployed, dailyTurns: 300, tapEnabled: true, clock: CLOCK, propose: vi.fn(async () => ({ kind: 'offer_now' as const })) });
    expect(notDeployed.chatSettleTap).toHaveBeenCalledTimes(1);
    expect(notDeployed.chatSettle).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', REPLY_TAP_GAP, null, NOW_ISO);
    expect(r.outcomes).toEqual({ chat: 1 });
  });
  it('a refused offer settle falls back as any reply does today', async () => {
    const s = store({ chatSettleTap: vi.fn(async (): Promise<Json> => ({ status: 'invalid_request' })) });
    await runChatTick({ store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK, propose: vi.fn(async () => ({ kind: 'offer_now' as const })) });
    expect(s.chatSettle).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'fallback', null, null, NOW_ISO);
  });
  it('end to end with the real chat module: "abhi free hoon ji" with a now model gives one offer with the button', async () => {
    const s = store({}, 'abhi free hoon ji');
    const r = await runChatTick({
      store: s, dailyTurns: 300, tapEnabled: true, clock: CLOCK,
      chatDeps: { runner: runner({ action: 'now', reply: '' }) },
    });
    expect(s.chatSettleTap).toHaveBeenCalledWith(ITEM.thread_id, ITEM.claimed_at, 'reply', REPLY_TAP_OFFER_HINGLISH, null, NOW_ISO);
    expect(r.outcomes).toEqual({ chat_tap: 1 });
  });
});
