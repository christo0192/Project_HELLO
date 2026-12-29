/**
 * More tries of the chat model call: one that hangs is stopped after 2 s and asked again, that one after 2.5 s more, and the
 * third has the rest of the 8 s of the whole call. Both bots, through the shared runner and a stand-in for fetch (no
 * network, invented texts).
 */
import { stat } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getWhatsappChatRunner, proposeChatReply, resetWhatsappChatRunnerForTests, WHATSAPP_CHAT_TIMEOUT_MS, WHATSAPP_CHAT_TRY_MS,
  withMoreTries,
} from '../integrations/whatsapp/chat.js';
import { proposeLexyReply } from '../integrations/whatsapp/lexy-chat.js';

// Before the imports: the runner keeps the setTimeout it finds when it is loaded.
vi.hoisted(() => { vi.useFakeTimers(); });

const SECOND = WHATSAPP_CHAT_TRY_MS[0]!;                // when the second try starts after a hang
const THIRD = SECOND + WHATSAPP_CHAT_TRY_MS[1]!;      // and the third
const SAID = 'The role is in our Pune office.';
type Step = 'hang' | 'hang in the body' | 'network' | 'bad json' | number | { after: number } | Deaf;
/** A call that does not react to its signal: `ms` until it answers or fails, in fetch or in the body (Infinity: never). */
interface Deaf { deaf: 'fetch' | 'body'; ms: number; end?: 'fails' | 'other' }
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
    if (typeof step === 'object' && 'deaf' in step) {
      const late = async () => {
        await new Promise<void>((r) => { if (step.ms !== Infinity) setTimeout(r, step.ms); });
        if (step.end === 'fails') throw new TypeError('terminated');
        return step.end === 'other' ? good.replace(SAID, 'Late words.') : good;
      };
      if (step.deaf === 'body') return { ok: true, status: 200, text: late };
      return answer(200, await late());
    }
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

describe.each(['christy', 'lexy'] as const)('more tries, %s', (bot) => {
  const saved = process.env.DEEPSEEK_API_KEY;
  beforeEach(() => { process.env.DEEPSEEK_API_KEY = 'unit-test-placeholder'; resetWhatsappChatRunnerForTests(); });
  afterEach(() => {
    if (saved === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = saved;
    vi.unstubAllGlobals(); resetWhatsappChatRunnerForTests();
  });

  it('the times: 2 s, 2.5 s, and 3.5 s are left', () => {
    expect([SECOND, THIRD, WHATSAPP_CHAT_TIMEOUT_MS - THIRD]).toEqual([2_000, 4_500, 3_500]);
  });

  it('a good answer, also a slow one just in time: one request, no timer left', async () => {
    for (const ms of [600, SECOND - 1]) {
      provider({ after: ms });
      expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: ms });
      expect(sent).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it.each(['hang', 'hang in the body'] as const)('%s once, then answers: the same request again after 2 s', async (step) => {
    provider(step);
    expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: SECOND + 600 });
    expect(sent.map((s) => s.at)).toEqual([0, SECOND]);
    expect(sent[1].body).toBe(sent[0].body);
    expect(sent.map((s) => s.signal.aborted)).toEqual([true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['hang', 'hang in the body'] as const)('%s twice, then answers: the third request after 4.5 s', async (step) => {
    provider(step, step);
    expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: THIRD + 600 });
    expect(sent.map((s) => s.at)).toEqual([0, SECOND, THIRD]);
    expect(new Set(sent.map((s) => s.body)).size).toBe(1);
    expect(sent.map((s) => s.signal.aborted)).toEqual([true, true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a slow answer just in time: at the second try and at the third', async () => {
    provider('hang', { after: THIRD - SECOND - 1 });
    expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: THIRD - 1 });
    expect(sent).toHaveLength(2);
    provider('hang', 'hang', { after: WHATSAPP_CHAT_TIMEOUT_MS - THIRD - 1 });
    expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: WHATSAPP_CHAT_TIMEOUT_MS - 1 });
    expect(sent).toHaveLength(3);
  });

  it('hangs three times: the fallback at 8 s, no fourth request', async () => {
    provider('hang', 'hang', 'hang', 'hang');
    expect(await ask(bot)).toEqual({ result: { kind: 'fallback', code: 'model_timeout' }, end: WHATSAPP_CHAT_TIMEOUT_MS });
    expect(sent.map((s) => s.at)).toEqual([0, SECOND, THIRD]);
  });

  it.each([400, 401, 402, 429, 'bad json'] as const)('%s: not asked again, also not at the second try', async (step) => {
    for (const before of [[], ['hang']] as Step[][]) {
      provider(...before, step);
      expect((await ask(bot)).result).toEqual({ kind: 'fallback', code: step === 'bad json' ? 'model_bad_json' : 'model_error' });
      expect(sent).toHaveLength(before.length + 1);
    }
  });

  it.each([500, 503, 'network'] as const)('%s: the next try at once, never a fourth', async (step) => {
    provider(step);
    expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: 600 });
    expect(sent).toHaveLength(2);
    provider(step, step);
    expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: 600 });
    expect(sent).toHaveLength(3);
    provider(step, step, step, step);
    expect((await ask(bot)).result).toEqual({ kind: 'fallback', code: 'model_error' });
    expect(sent).toHaveLength(3);
    provider(step, 'hang', step);      // the second try has its own 2.5 s, from its own start
    expect((await ask(bot)).result).toEqual({ kind: 'fallback', code: 'model_error' });
    expect(sent.map((s) => s.at)).toEqual([0, 0, THIRD - SECOND]);
  });

  it('three tries count as one call for the breaker: it opens after five failed calls, not after two', async () => {
    provider(...Array<Step>(30).fill(500));
    for (let i = 0; i < 5; i += 1) { await bots[bot](); }
    expect(sent.length).toBe(15);
    expect(await bots[bot]()).toEqual({ kind: 'fallback', code: 'model_unavailable' });
    expect(sent.length).toBe(15);
  });

  it('the caller stops first (a whole time shorter than the first try): no second request', async () => {
    provider('hang');
    const p = getWhatsappChatRunner().runDeepseek('json', { timeoutMs: 1_000 }).catch((e: { category?: string }) => e.category);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toBe('timeout');
    expect(sent).toHaveLength(1);
  });

  describe('a call that does not react to its signal', () => {
    const lost: unknown[] = [];
    const note = (e: unknown) => { lost.push(e); };
    beforeEach(() => { lost.length = 0; process.on('unhandledRejection', note); });
    afterEach(() => { process.off('unhandledRejection', note); });
    /** Unhandled rejections are reported between two turns of the event loop; reading a file takes a real one (the timers are not real). */
    const settled = async () => { await stat('.'); await stat('.'); };

    it.each(['fetch', 'body'] as const)('hangs in the %s: each try ends in time, the whole at 8 s', async (deaf) => {
      const never: Deaf = { deaf, ms: Infinity };
      provider(never);
      expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: SECOND + 600 });
      provider(never, never);
      expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: THIRD + 600 });
      expect(sent.map((s) => s.at)).toEqual([0, SECOND, THIRD]);
      for (const first of [never, 500] as const) {      // the last try hangs after two hangs, and after an error at once
        provider(first, never, never, never);
        expect(await ask(bot)).toEqual({ result: { kind: 'fallback', code: 'model_timeout' }, end: WHATSAPP_CHAT_TIMEOUT_MS });
        expect(sent).toHaveLength(3);
      }
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['fetch', 'body'] as const)('answers or fails late in the %s: dropped, and no unhandled rejection', async (deaf) => {
      for (const end of ['fails', 'other'] as const) {
        // the first try comes back while the second is running; then all three after the end
        provider({ deaf, ms: SECOND + 300, end });
        expect(await ask(bot)).toEqual({ result: { kind: 'reply', text: SAID }, end: SECOND + 600 });
        const late: Deaf = { deaf, ms: 9_000, end };
        provider(late, late, late);
        expect(await ask(bot)).toEqual({ result: { kind: 'fallback', code: 'model_timeout' }, end: WHATSAPP_CHAT_TIMEOUT_MS });
        expect(sent).toHaveLength(3);
      }
      await settled();
      expect(lost).toEqual([]);
    });
  });
});

describe('listeners', () => {
  it('none is left on the signal after 100 calls on it, whatever they brought', async () => {
    const whole = new AbortController().signal;
    let on = 0;
    const add = whole.addEventListener.bind(whole); const remove = whole.removeEventListener.bind(whole);
    whole.addEventListener = ((...a: Parameters<typeof add>) => { on += 1; add(...a); }) as typeof whole.addEventListener;
    whole.removeEventListener = ((...a: Parameters<typeof remove>) => { on -= 1; remove(...a); }) as typeof whole.removeEventListener;
    for (let i = 0; i < 100; i += 1) {
      let n = 0;
      const call = withMoreTries(async () => {
        n += 1;
        if (i % 4 === 1 && n === 1) throw new TypeError('fetch failed');
        if (i % 4 === 2) throw new TypeError('fetch failed');
        return answer(i % 4 === 3 ? 503 : 200, good);
      });
      await call({ url: 'https://example.invalid', init: { signal: whole } }).catch(() => undefined);
      expect(n).toBe([1, 2, 3, 3][i % 4]);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(on).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
