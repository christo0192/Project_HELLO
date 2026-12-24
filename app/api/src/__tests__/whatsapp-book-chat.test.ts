/**
 * M063 "book a call time" in Christy's chat (spec 7). Pins:
 * - parity off: `book` / `booked` absent or false, the worker's bookEnabled off, a store without bookStatus,
 *   a null / not offerable / thrown status: the system prompt, the user json, the actions, the prompt version,
 *   every result and every settle are byte for byte what they are without any booking input;
 * - with `book`: BOOK_RULE in the USER json (`call_time`), `schedule` after `now` and before `website`, version
 *   `-bk1`; a `schedule` answer is `{ kind: 'book' }` and the model's words are dropped; the re-ask on a
 *   question that is not a call ask; `schedule` without book is today's model_bad_action;
 * - with `booked`: call_status is BOOKED_STATUS;
 * - the worker: one bookStatus read per claimed thread, the strict reader over the trailing candidate
 *   messages newest first, ONE chatSettleBook with the right kind / arg; no chatSettleBook: a handoff settle.
 * Every person, job and message is invented.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BOOKED_STATUS,
  BOOK_RULE,
  CHAT_PROMPT_VERSION,
  buildChatUserPrompt,
  chatPromptVersionFor,
  chatSystemPromptFor,
  proposeChatReply,
  type ChatInput,
} from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import type { BookStatus, ClaimedChat, Json, WhatsappStore } from '../integrations/whatsapp/store.js';

const THREAD = '00000000-0000-4000-8000-0000000000c1';
const JD = 'Inside Sales Associate in our Pune office, Monday to Friday.';
/** Thu 24 Dec 2026 14:10 IST. */
const NOW = '2026-12-24T08:40:00.000Z';

const LANES = ['warm', 'cold'] as const;
const STATES = ['notice_sent', 'deferred', 'asked', 'yes', 'late_yes', 'no', 'none'];
const SAYS = ['where is the office?', 'call me at 5 pm', 'tomorrow 11 am', 'can I choose a time?', 'is 5 pm ok for the interview?', 'kya ye remote hai?'];
const ANSWERS: ReadonlyArray<Record<string, string>> = [
  { action: 'reply', reply: 'It is in our Pune office.' },
  { action: 'reply', reply: "I'll call you at 5 PM." },
  { action: 'schedule', reply: 'Sure, booked for 5 pm.' },
  { action: 'yes', reply: '' },
  { action: 'tomorrow', reply: '' },
  { action: 'unknown', reply: 'I do not have that detail.' },
];

function input(lane: 'warm' | 'cold', state: string, say: string, extra: Record<string, unknown> = {}): ChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: JD },
    lane,
    state,
    allowed: lane === 'cold' && state === 'asked' ? ['yes', 'no', 'stop'] : ['tomorrow', 'no', 'stop'],
    hours: { open: '09:00', close: '21:00' },
    chat: [{ from: 'christy', text: 'Hi {name}, this is Christy from Interview Kickstart.' }, { from: 'candidate', text: say }],
    ...extra,
  } as ChatInput;
}

function claimed(lane: 'warm' | 'cold', chat: ClaimedChat['chat']): ClaimedChat {
  return {
    thread_id: THREAD, lane, state: lane === 'cold' ? 'yes' : 'notice_sent', claimed_at: '2026-12-24T08:39:59.000Z',
    job_title: 'Inside Sales Associate', job_description: JD, deferrals_left: 2, chat,
  };
}

async function matrix(extra: Record<string, unknown>, workerExtra: Record<string, unknown>, storeExtra: Record<string, unknown>): Promise<string> {
  const out: unknown[] = [chatSystemPromptFor(false), chatSystemPromptFor(true)];
  for (const lane of LANES) {
    for (const state of STATES) {
      for (const say of SAYS) out.push(buildChatUserPrompt(input(lane, state, say, extra)));
    }
  }
  for (const lane of LANES) {
    for (const state of ['asked', 'yes', 'notice_sent']) {
      for (const say of SAYS) {
        for (const answer of ANSWERS) {
          const seen: unknown[] = [];
          let trace: unknown = null;
          const runner = { runDeepseek: async (prompt: string, opts?: { system?: string }) => { seen.push([prompt, opts?.system]); return JSON.stringify(answer); } };
          const result = await proposeChatReply(input(lane, state, say, extra), { runner, trace: (t) => { trace = t; } });
          out.push([lane, state, say, answer, result, seen, trace]);
        }
      }
    }
  }
  for (const answer of ANSWERS) {
    for (const lane of LANES) {
      const settles: unknown[] = [];
      const store = {
        chatClaim: async () => ({ status: 'ok', items: [claimed(lane, [{ from: 'candidate', kind: 'text', text: 'call me at 5 pm' }])] }),
        chatSettle: async (...args: unknown[]) => { settles.push(['settle', ...args]); return { status: 'ok', sent: 'chat' }; },
        ...storeExtra,
      };
      const runner = { runDeepseek: async () => JSON.stringify(answer) };
      const logs: unknown[] = [];
      const r = await runChatTick({
        store: store as never, dailyTurns: 300, chatDeps: { runner }, clock: () => new Date(NOW), log: (e: string, f: unknown) => { logs.push([e, f]); }, ...workerExtra,
      } as never);
      out.push([answer, lane, r, settles, logs]);
    }
  }
  return JSON.stringify(out);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('M063 parity off: byte for byte the chat without booking', () => {
  it('book / booked false, bookEnabled false, or no usable status: every output equals the no-booking run', async () => {
    const base = sha(await matrix({}, {}, {}));
    const offerable = { bookStatus: async (): Promise<BookStatus> => ({ offerable: true, booked: true, slot: '202612251100' }), chatSettleBook: async () => ({ status: 'ok', action: 'book_list' }) };
    expect(sha(await matrix({ book: false, booked: false }, {}, {}))).toBe(base);
    // The env arm off: the store methods are never asked, whatever they would answer.
    expect(sha(await matrix({}, { bookEnabled: false }, offerable))).toBe(base);
    expect(sha(await matrix({}, {}, offerable))).toBe(base);
    // Armed, but the database switch off (offerable false, nothing booked), no method, null, or a thrown read.
    expect(sha(await matrix({}, { bookEnabled: true }, { bookStatus: async () => ({ offerable: false, booked: false, slot: null }) }))).toBe(base);
    expect(sha(await matrix({}, { bookEnabled: true }, {}))).toBe(base);
    expect(sha(await matrix({}, { bookEnabled: true }, { bookStatus: async () => null }))).toBe(base);
    expect(sha(await matrix({}, { bookEnabled: true }, { bookStatus: async () => { throw new Error('down'); } }))).toBe(base);
  });
  it('CONTROL: the matrix sees book and booked (it is not blind)', async () => {
    const base = sha(await matrix({}, {}, {}));
    expect(sha(await matrix({ book: true }, {}, {}))).not.toBe(base);
    expect(sha(await matrix({ booked: true }, {}, {}))).not.toBe(base);
  });
  it("the prompt version without booking is today's", () => {
    expect(chatPromptVersionFor(false)).toBe(CHAT_PROMPT_VERSION);
    expect(chatPromptVersionFor(false, false, false)).toBe(CHAT_PROMPT_VERSION);
    expect(chatPromptVersionFor(true, true)).toBe(`${CHAT_PROMPT_VERSION}-tap3-k1`);
  });
});

describe('M063 book on: the prompt', () => {
  it('BOOK_RULE goes in the user json as call_time, never the system prompt; schedule after now, before website', () => {
    const u = JSON.parse(buildChatUserPrompt(input('warm', 'notice_sent', 'call me at 5 pm', { book: true }))!);
    expect(u.call_time).toBe(BOOK_RULE);
    expect(u.actions).toEqual(['reply', 'unknown', 'no', 'stop', 'tomorrow', 'schedule']);
    const tap = JSON.parse(buildChatUserPrompt(input('warm', 'notice_sent', 'call me at 5 pm', {
      book: true, tap: true, knowledge: { items: [], website: 'https://example.invalid', payText: null, payItemId: null },
    }))!);
    const a: string[] = tap.actions;
    expect(a.slice(-3)).toEqual(['now', 'schedule', 'website']);
    expect(chatSystemPromptFor(true)).not.toContain('schedule');
    expect(chatSystemPromptFor(false)).not.toContain('schedule');
  });
  it('the rule and the booked status say what the contract says', () => {
    expect(BOOK_RULE).toBe(
      'The candidate can choose the time of your call, today or within the next 3 days. When they want the call at a '
      + 'certain time or day, or want to choose, change or cancel the time of the call, action "schedule": code reads '
      + 'the time from their own words and asks them to confirm. This wins over rule 9 for choosing a time. Never write a '
      + 'time, a day or a date yourself, never repeat theirs, and never say that a call is booked, moved or cancelled.',
    );
    expect(BOOKED_STATUS).toBe('A call is booked at a time the candidate chose. Never state, guess or repeat that time, and never say the call is moved or cancelled.');
  });
  it('booked: call_status is BOOKED_STATUS (with or without book)', () => {
    for (const extra of [{ booked: true }, { booked: true, book: true }]) {
      expect(JSON.parse(buildChatUserPrompt(input('warm', 'notice_sent', 'hi', extra))!).call_status).toBe(BOOKED_STATUS);
    }
    expect(JSON.parse(buildChatUserPrompt(input('warm', 'notice_sent', 'hi', { booked: true }))!).actions).not.toContain('schedule');
  });
  it('prompt version -bk1 after -tap3, before -k1', async () => {
    expect(chatPromptVersionFor(false, false, true)).toBe(`${CHAT_PROMPT_VERSION}-bk1`);
    expect(chatPromptVersionFor(true, true, true)).toBe(`${CHAT_PROMPT_VERSION}-tap3-bk1-k1`);
    for (const [extra, want] of [[{ book: true }, '-bk1'], [{ booked: true }, '-bk1'], [{}, '']] as const) {
      let v = '';
      await proposeChatReply(input('warm', 'notice_sent', 'hello', extra), {
        runner: { runDeepseek: async () => JSON.stringify({ action: 'reply', reply: 'Hello.' }) },
        trace: (t) => { v = t.promptVersion; },
      });
      expect(v).toBe(`${CHAT_PROMPT_VERSION}${want}`);
    }
  });
});

describe('M063 book on: the schedule action', () => {
  const run = async (say: string, answers: Record<string, string>[], extra: Record<string, unknown> = { book: true }) => {
    const seen: string[] = [];
    let i = 0;
    const result = await proposeChatReply(input('warm', 'notice_sent', say, extra), {
      runner: { runDeepseek: async (prompt: string) => { seen.push(prompt); return JSON.stringify(answers[Math.min(i++, answers.length - 1)]); } },
    });
    return { result, seen };
  };
  it("schedule -> { kind: 'book' }; the model's words (a time, a promise) are dropped whole", async () => {
    for (const reply of ['Sure, booked for 5 pm.', "Done! I'll call you tomorrow at 11 AM.", '']) {
      const { result, seen } = await run('call me at 5 pm', [{ action: 'schedule', reply }]);
      expect(result).toEqual({ kind: 'book' });
      expect(seen).toHaveLength(1);
    }
    // Cold lane too (choosing a time is the Yes; only the tap books).
    const cold = await proposeChatReply(input('cold', 'asked', 'kal subah 11 baje', { book: true }), {
      runner: { runDeepseek: async () => JSON.stringify({ action: 'schedule', reply: 'Booked!' }) },
    });
    expect(cold).toEqual({ kind: 'book' });
  });
  it('schedule without book is not an action (model_bad_action, as today)', async () => {
    const { result } = await run('call me at 5 pm', [{ action: 'schedule', reply: 'Booked.' }], {});
    expect(result).toEqual({ kind: 'fallback', code: 'model_bad_action' });
  });
  it('a question that is not a call ask: ask once more without schedule; a second schedule is a handoff', async () => {
    const again = await run('is 5 pm ok for the interview?', [{ action: 'schedule', reply: '' }, { action: 'reply', reply: 'The interview is with the hiring team.' }]);
    expect(again.seen).toHaveLength(2);
    const second = JSON.parse(again.seen[1]!);
    expect(second.actions).not.toContain('schedule');
    expect(second).not.toHaveProperty('call_time');
    expect(again.result).toEqual({ kind: 'reply', text: 'The interview is with the hiring team.' });
    const twice = await run('is 5 pm ok for the interview?', [{ action: 'schedule', reply: '' }]);
    expect(twice.result).toEqual({ kind: 'handoff', code: 'question_not_answered' });
    // A call ask keeps schedule ("can you call me at 5 pm?").
    const ask = await run('can you call me at 5 pm?', [{ action: 'schedule', reply: '' }]);
    expect(ask.result).toEqual({ kind: 'book' });
    expect(ask.seen).toHaveLength(1);
  });
});

// ── the worker ──────────────────────────────────────────────────────────────────────────────────

function workerStore(item: ClaimedChat, over: Partial<WhatsappStore> = {}) {
  const calls: [string, unknown[]][] = [];
  const store = {
    chatClaim: async () => ({ status: 'ok', items: [item] }),
    chatSettle: async (...a: unknown[]) => { calls.push(['chatSettle', a]); return { status: 'ok', sent: 'handoff' } as Json; },
    bookStatus: async (...a: unknown[]) => { calls.push(['bookStatus', a]); return { offerable: true, booked: false, slot: null } as BookStatus; },
    chatSettleBook: async (...a: unknown[]) => { calls.push(['chatSettleBook', a]); return { status: 'ok', action: 'book_ask_ok' } as Json; },
    ...over,
  };
  return { store: store as unknown as WhatsappStore, calls };
}

async function tick(store: WhatsappStore, answer: Record<string, string>, extra: Record<string, unknown> = {}) {
  const prompts: string[] = [];
  const logs: [string, unknown][] = [];
  const r = await runChatTick({
    store,
    dailyTurns: 300,
    chatDeps: { runner: { runDeepseek: async (p: string) => { prompts.push(p); return JSON.stringify(answer); } } },
    clock: () => new Date(NOW),
    log: (e, f) => { logs.push([e, f]); },
    bookEnabled: true,
    ...extra,
  });
  return { r, prompts, logs };
}

describe('M063 worker', () => {
  it('reads bookStatus once per claimed thread and passes book / booked to the model', async () => {
    const w = workerStore(claimed('warm', [{ from: 'candidate', kind: 'text', text: 'where is the office?' }]), {
      bookStatus: async (...a: unknown[]) => { w.calls.push(['bookStatus', a]); return { offerable: true, booked: true, slot: '202612251100' }; },
    });
    const t = await tick(w.store, { action: 'reply', reply: 'It is in Pune.' });
    expect(w.calls.filter((c) => c[0] === 'bookStatus')).toEqual([['bookStatus', [THREAD, NOW]]]);
    const u = JSON.parse(t.prompts[0]!);
    expect(u.call_time).toBe(BOOK_RULE);
    expect(u.call_status).toBe(BOOKED_STATUS);
    expect(w.calls.map((c) => c[0])).toEqual(['bookStatus', 'chatSettle']);
  });

  it('schedule: the newest readable trailing candidate message decides; ONE chatSettleBook (at)', async () => {
    const w = workerStore(claimed('warm', [
      { from: 'christy', kind: 'reply', code: 'fallback' },
      { from: 'candidate', kind: 'text', text: 'tomorrow 11 am' },
      { from: 'candidate', kind: 'text', text: 'call me at 5 pm' },
      { from: 'candidate', kind: 'text', text: 'please, any time works for me' },
    ]));
    const t = await tick(w.store, { action: 'schedule', reply: 'Booked for 6 pm!' }, { bookExcludePhoneParsing: () => true });
    expect(w.calls.filter((c) => c[0] === 'chatSettleBook')).toEqual([
      ['chatSettleBook', [THREAD, '2026-12-24T08:39:59.000Z', 'at', '202612241700', true, NOW]],
    ]);
    expect(w.calls.some((c) => c[0] === 'chatSettle')).toBe(false);
    expect(t.r.outcomes).toEqual({ book_book_ask_ok: 1 });
    expect(t.logs).toContainEqual(['whatsapp_chat_book', { code: 'at' }]);
    // Logs carry codes only: never the slot, the words or a number.
    expect(JSON.stringify(t.logs)).not.toMatch(/2026122417|5 pm|6 pm|Booked/);
  });

  it('schedule: a refused time gives kind refused with its reason; nothing readable gives none / null', async () => {
    const refused = workerStore(claimed('cold', [{ from: 'candidate', kind: 'text', text: '10 pm' }]));
    await tick(refused.store, { action: 'schedule', reply: '' });
    expect(refused.calls.find((c) => c[0] === 'chatSettleBook')![1].slice(2, 5)).toEqual(['refused', 'out_of_hours', false]);
    const none = workerStore(claimed('warm', [
      { from: 'candidate', kind: 'text', text: '5 pm' },
      { from: 'christy', kind: 'text', text: 'Thanks.' },
      { from: 'candidate', kind: 'text', text: 'I want to pick another time' },
    ]));
    await tick(none.store, { action: 'schedule', reply: '' });
    // Only the messages after her last one count: "5 pm" is not trailing.
    expect(none.calls.find((c) => c[0] === 'chatSettleBook')![1].slice(2, 4)).toEqual(['none', null]);
  });

  it('a store without chatSettleBook settles the turn as a handoff (the claim is released)', async () => {
    const item = claimed('warm', [{ from: 'candidate', kind: 'text', text: '5 pm' }]);
    const calls: [string, unknown[]][] = [];
    const store = {
      chatClaim: async () => ({ status: 'ok', items: [item] }),
      chatSettle: async (...a: unknown[]) => { calls.push(['chatSettle', a]); return { status: 'ok', sent: 'handoff' }; },
      bookStatus: async () => ({ offerable: true, booked: false, slot: null }),
    } as unknown as WhatsappStore;
    const t = await tick(store, { action: 'schedule', reply: 'Booked!' });
    expect(calls).toEqual([['chatSettle', [THREAD, item.claimed_at, 'handoff', null, null, NOW]]]);
    expect(t.r.outcomes).toEqual({ handoff: 1 });
  });

  it('a failed chatSettleBook falls back to a handoff settle; a throwing phone-parsing read is false', async () => {
    const w = workerStore(claimed('warm', [{ from: 'candidate', kind: 'text', text: '5 pm' }]), {
      chatSettleBook: async (...a: unknown[]) => { w.calls.push(['chatSettleBook', a]); return { status: 'db_error' }; },
    });
    const t = await tick(w.store, { action: 'schedule', reply: '' }, { bookExcludePhoneParsing: () => { throw new Error('x'); } });
    expect(w.calls.find((c) => c[0] === 'chatSettleBook')![1][4]).toBe(false);
    expect(w.calls.filter((c) => c[0] === 'chatSettle').map((c) => c[1][2])).toEqual(['handoff']);
    expect(t.logs).toContainEqual(['whatsapp_chat_book_unsettled', { code: 'db_error' }]);
  });

  it('not offerable: the model never gets schedule, and a schedule answer is model_bad_action (today)', async () => {
    const w = workerStore(claimed('warm', [{ from: 'candidate', kind: 'text', text: '5 pm' }]), {
      bookStatus: async () => ({ offerable: false, booked: false, slot: null }),
    });
    const t = await tick(w.store, { action: 'schedule', reply: '' });
    expect(JSON.parse(t.prompts[0]!).actions).not.toContain('schedule');
    expect(w.calls.some((c) => c[0] === 'chatSettleBook')).toBe(false);
    expect(t.logs).toContainEqual(['whatsapp_chat_fallback', { code: 'model_bad_action' }]);
  });
});
