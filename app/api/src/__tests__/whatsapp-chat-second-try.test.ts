/**
 * The second try of the chat model call: a call that hangs is stopped after 2.5 s and asked once more, inside the 8 s of
 * the whole call. Both bots, through the shared runner and a stand-in for fetch (no network, invented texts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getWhatsappChatRunner, proposeChatReply, resetWhatsappChatRunnerForTests, WHATSAPP_CHAT_FIRST_TRY_MS, WHATSAPP_CHAT_TIMEOUT_MS,
} from '../integrations/whatsapp/chat.js';
import { proposeLexyReply } from '../integrations/whatsapp/lexy-chat.js';

// Before the imports: the runner keeps the setTimeout it finds when it is loaded.
vi.hoisted(() => { vi.useFakeTimers(); });

const SAID = 'The role is in our Pune office.';
type Step = 'hang' | 'hang in the body' | 'network' | 'bad json' | number | { after: number };
let sent: Array<{ at: number; body: string; signal: AbortSignal }>;
let t0: number;

const good = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ action: 'reply', reply: SAID }) } }] });
const answer = (status: number, body: string) => ({ ok: status < 400, status, text: async () => body });
const hang = (signal: AbortSignal) => new Promise<never>((_ok, fail) => {
  const stop = () => fail(new DOMException('This operation was aborted', 'AbortError'));
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop);
});
/** What the provider does at each request, in order; after the last step it answers well. A number is an HTTP error. */
function provider(...steps: Step[]): void {
  sent = []; t0 = Date.now();
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const signal = init.signal!; const step = steps[sent.length];
    sent.push({ at: Date.now() - t0, body: String(init.body), signal });
    if (step === 'hang') return hang(signal);
    if (step === 'hang in the body') return { ok: true, status: 200, text: () => hang(signal) };
    if (step === 'network') throw new TypeError('fetch failed');
    if (step === 'bad json') return answer(200, JSON.stringify({ choices: [{ message: { content: 'not json' } }] }));
    if (typeof step === 'number') return answer(step, 'no');
    await new Promise((r) => setTimeout(r, step?.after ?? 600));
    return answer(200, good);
  });
}
const job = { title: 'Learning Advisor', description: 'Full-time role in our Pune office.' };
const bots = {
  christy: () => proposeChatReply({
    job, lane: 'cold', state: 'asked', allowed: ['yes', 'no', 'stop'], hours: { open: '09:00', close: '21:00' },
    chat: [{ from: 'christy', text: 'Hi Meera, may I call you?' }, { from: 'candidate', text: 'where is the office?' }],
  }),
  lexy: () => proposeLexyReply({
    job, inviteStatus: 'not_booked', approvedAnswers: [],
    chat: [{ from: 'lexy', text: 'Hi Meera, here is your link.' }, { from: 'candidate', text: 'where is the office?' }],
  }),
};
async function ask(bot: keyof typeof bots) {
  let end = -1;
  const p = bots[bot]().then((r) => { end = Date.now() - t0; return r; });
  await vi.advanceTimersByTimeAsync(20_000);
  return { result: await p, end };
}

describe.each(['christy', 'lexy'] as const)('second try, %s', (bot) => {
  const saved = process.env.DEEPSEEK_API_KEY;
  beforeEach(() => { process.env.DEEPSEEK_API_KEY = 'unit-test-placeholder'; resetWhatsappChatRunnerForTests(); });
  afterEach(() => {
    if (saved === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = saved;
    vi.unstubAllGlobals(); resetWhatsappChatRunnerForTests();
  });

  it('a good answer, also a slow one just in time: one request, no timer left', async () => {
    for (const ms of [600, WHATSAPP_CHAT_FIRST_TRY_MS - 1]) {
      provider({ after: ms });
      expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: ms });
      expect(sent).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it.each(['hang', 'hang in the body'] as const)('%s once, then answers: the same request again after 2.5 s', async (step) => {
    provider(step);
    expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: WHATSAPP_CHAT_FIRST_TRY_MS + 600 });
    expect(sent.map((s) => s.at)).toEqual([0, WHATSAPP_CHAT_FIRST_TRY_MS]);
    expect(sent[1].body).toBe(sent[0].body);
    expect(sent.map((s) => s.signal.aborted)).toEqual([true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hangs twice: the fallback at 8 s, no third request', async () => {
    provider('hang', 'hang', 'hang');
    expect(await ask(bot)).toEqual({ result: { kind: 'fallback', code: 'model_timeout' }, end: WHATSAPP_CHAT_TIMEOUT_MS });
    expect(sent.map((s) => s.at)).toEqual([0, WHATSAPP_CHAT_FIRST_TRY_MS]);
  });

  it.each([400, 401, 402, 429, 'bad json'] as const)('%s: no second try', async (step) => {
    provider(step);
    expect((await ask(bot)).result).toEqual({ kind: 'fallback', code: step === 'bad json' ? 'model_bad_json' : 'model_error' });
    expect(sent).toHaveLength(1);
  });

  it.each([500, 503, 'network'] as const)('%s: one second try at once, never a third', async (step) => {
    provider(step);
    expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: 600 });
    expect(sent).toHaveLength(2);
    provider(step, step, step);
    expect((await ask(bot)).result).toEqual({ kind: 'fallback', code: 'model_error' });
    expect(sent).toHaveLength(2);
  });

  it('two tries count as one call for the breaker: it opens after five failed calls, not after three', async () => {
    provider(...Array<Step>(20).fill(500));
    for (let i = 0; i < 5; i += 1) { await bots[bot](); }
    expect(sent.length).toBe(10);
    expect(await bots[bot]()).toEqual({ kind: 'fallback', code: 'model_unavailable' });
    expect(sent.length).toBe(10);
  });

  it('the caller stops first (a whole time shorter than the first try): no second request', async () => {
    provider('hang');
    const p = getWhatsappChatRunner().runDeepseek('json', { timeoutMs: 1_000 }).catch((e: { category?: string }) => e.category);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toBe('timeout');
    expect(sent).toHaveLength(1);
  });
});
