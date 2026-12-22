/**
 * WhatsApp simulation fixes (2026-12-22): one block per problem of C:/tmp/wa-sim-2026-12-22/report.md, each
 * with the exact lines of the simulation transcripts as inputs. The database side (0235: Christy's chat limit,
 * the tap notice's variant in the history) is proven on real rows by
 * app/supabase/tests/whatsapp_sim_fixes_assert.sql. All data here is invented.
 */
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_PROMPT_VERSION,
  CHAT_SYSTEM_PROMPT,
  APPROVED_ANSWERS_RULE,
  buildChatUserPrompt,
  chatPromptVersionFor,
  filterReply,
  keepPassingSentences,
  proposeChatReply,
  type ChatInput,
} from '../integrations/whatsapp/chat.js';
import { historyForModel, runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { classifyInbound, mentionsCallNow } from '../integrations/whatsapp/classify.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { filterLexyReply, LEXY_PROMPT_VERSION, LINK_SENT_NOTE, proposeLexyReply, withoutRefusedSentences } from '../integrations/whatsapp/lexy-chat.js';
import { settleArgs } from '../integrations/whatsapp/lexy-chat-worker.js';
import {
  WHATSAPP_LOOP_WAKE_KEYS,
  createWhatsappRuntime,
  wakeSenderAfterSettle,
  withLexySenderWake,
  withSenderWake,
} from '../integrations/whatsapp/runtime.js';
import type { ClaimedChat, ClaimedMessage, Json, LexyStore, WhatsappStore } from '../integrations/whatsapp/store.js';
import {
  REPLY_CALL_SOON_HINDI,
  REPLY_CALL_SOON_HINGLISH,
  REPLY_CHAT_LIMIT,
  REPLY_CHAT_LIMIT_ASK,
  REPLY_CHAT_LIMIT_CALL,
  REPLY_CHAT_LIMIT_HINDI,
  REPLY_FALLBACK,
  REPLY_HANDOFF,
  REPLY_TAP_JUST_WORDS,
  REPLY_TAP_JUST_WORDS_HINGLISH,
  REPLY_TAP_SOON,
  WARM_TAP_TEMPLATE_BODY,
  WARM_TEMPLATE_BODY,
  chatLanguageOf,
} from '../integrations/whatsapp/texts.js';
import { WAKE_KEYS, isPhoneWakeKey, resetWakeBusForTests, wake } from '../lib/wake-bus.js';
import { createWhatsappWebhookRouter, inboundWakes } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, metaStatusBody, signMetaWebhook } from './support/fake-meta-whatsapp.js';

const THREAD = '7a000000-0000-4000-8000-0000000000c1';
const SECRET = 'app-secret-invented-sim';
const PHONE_ID = '1234567899';
const DIGITS = '919999300001';
const JD = 'Business Development Associate at our Bengaluru office in HSR Layout, work from office 6 days a week, 11 AM to 8 PM.';

const LIVE_ENV = {
  WHATSAPP_ENABLED: 'true',
  WHATSAPP_CHAT_ENABLED: 'true',
  WHATSAPP_ACCESS_TOKEN: 'token-invented-sim',
  WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
  WHATSAPP_APP_SECRET: SECRET,
  WHATSAPP_VERIFY_TOKEN: 'verify-invented-sim',
} as NodeJS.ProcessEnv;

function fakeStore(over: Partial<WhatsappStore> = {}): WhatsappStore & { calls: [string, unknown[]][] } {
  const calls: [string, unknown[]][] = [];
  const rec = <T>(name: string, answer: T) => async (...args: unknown[]) => {
    calls.push([name, args]);
    return answer;
  };
  const base: WhatsappStore = {
    heartbeat: rec('heartbeat', { status: 'ok' } as Json),
    plan: rec('plan', { status: 'ok' } as Json),
    claim: rec('claim', { status: 'ok', items: [] as ClaimedMessage[] }),
    settle: rec('settle', { status: 'ok' } as Json),
    applyStatuses: rec('applyStatuses', { status: 'ok' } as Json),
    recordInbound: rec('recordInbound', { status: 'ok' } as Json),
    chatClaim: rec('chatClaim', { status: 'ok', items: [] as ClaimedChat[] }),
    chatSettle: rec('chatSettle', { status: 'ok', sent: 'chat' } as Json),
    reconcile: rec('reconcile', { status: 'ok' } as Json),
    overview: rec('overview', { status: 'ok', version: 3 } as Json),
    setSwitch: rec('setSwitch', { status: 'ok', version: 4 } as Json),
    candidateView: rec('candidateView', { first_name: 'Asha', threads: [] } as Json),
  };
  const merged = { ...base } as WhatsappStore & { calls: [string, unknown[]][] };
  for (const [k, v] of Object.entries(over)) {
    (merged as unknown as Record<string, unknown>)[k] = async (...args: unknown[]) => {
      calls.push([k, args]);
      return (v as (...a: unknown[]) => unknown)(...args);
    };
  }
  merged.calls = calls;
  return merged;
}

function item(over: Partial<ClaimedChat> = {}, candidate = 'What is the shift?'): ClaimedChat {
  return {
    thread_id: THREAD, lane: 'warm', state: 'notice_sent', claimed_at: '2026-11-03T05:00:00.000Z',
    job_title: 'Business Development Associate', job_description: JD, deferrals_left: 2,
    chat: [{ from: 'christy', kind: 'template', code: 'warm' }, { from: 'candidate', kind: 'text', text: candidate }],
    ...over,
  };
}

/** A runner stub answering one model JSON (or several in turn). */
function runner(...answers: Record<string, unknown>[]) {
  let i = 0;
  return { runDeepseek: vi.fn(async () => JSON.stringify(answers[Math.min(i++, answers.length - 1)])) };
}

function input(latest: string, over: Partial<ChatInput> = {}): ChatInput {
  return {
    job: { title: 'Business Development Associate', description: JD },
    lane: 'warm', state: 'notice_sent', allowed: ['stop', 'no', 'tomorrow'], hours: { open: '09:00', close: '21:00' },
    chat: [{ from: 'christy', text: 'Hi {name}, this is Christy ...' }, { from: 'candidate', text: latest }],
    ...over,
  };
}

const settledText = (store: { calls: [string, unknown[]][] }) => store.calls.filter((c) => c[0] === 'chatSettle').map((c) => [c[1][2], c[1][3], c[1][4]]);

// ── A. reply speed ────────────────────────────────────────────────────────────────────────────────

describe('A. reply speed: the chat and the sender are woken, the timers stay as the fallback', () => {
  const saved = process.env.LOOP_WAKE_MODE;
  afterEach(() => {
    if (saved === undefined) delete process.env.LOOP_WAKE_MODE; else process.env.LOOP_WAKE_MODE = saved;
    resetWakeBusForTests();
  });

  it('two closed keys, not phone keys (PHONE_WAKE_MODE does not gate them); the loops subscribe', () => {
    expect(WAKE_KEYS).toContain('whatsapp:chat');
    expect(WAKE_KEYS).toContain('whatsapp:sender');
    expect(isPhoneWakeKey('whatsapp:chat')).toBe(false);
    expect(WHATSAPP_LOOP_WAKE_KEYS).toEqual({ 'whatsapp-sender': ['whatsapp:sender'], 'whatsapp-chat': ['whatsapp:chat'] });
  });

  it('with LOOP_WAKE_MODE=on a wake runs the loop at once; off, nothing runs before the timer', async () => {
    for (const mode of ['on', 'off'] as const) {
      resetWakeBusForTests();
      process.env.LOOP_WAKE_MODE = mode;
      const store = fakeStore();
      // random 0.999: the first ticks are a whole interval away (10 s and 15 s), so only a wake can run them.
      const rt = createWhatsappRuntime({ env: LIVE_ENV, store, lexyStore: fakeLexy(), lexyPreflight: null, client: { sendTemplate: vi.fn(), sendReply: vi.fn() } as never,
        lexyBooking: () => ({ publicOn: false, bookUrl: null, requireR1Stage: false }), scheduler: { random: () => 0.999, wakeCoalesceMs: 5 } })!;
      rt.scheduler.start();
      try {
        wake('whatsapp:chat');
        wake('whatsapp:sender');
        await new Promise((r) => setTimeout(r, 400));
        const names = store.calls.map((c) => c[0]);
        if (mode === 'on') {
          expect(names).toContain('chatClaim');
          expect(names).toContain('claim');
        } else {
          expect(names).not.toContain('chatClaim');
          expect(names).not.toContain('claim');
        }
      } finally {
        await rt.stop();
      }
    }
  });

  it('a chat settle that queued something wakes the sender; nothing queued or an error does not', async () => {
    const w = vi.fn();
    wakeSenderAfterSettle({ status: 'ok', sent: 'chat' }, w);
    wakeSenderAfterSettle({ status: 'ok', sent: 'confirm_yes' }, w);
    wakeSenderAfterSettle({ status: 'ok', sent: 'none' }, w);
    wakeSenderAfterSettle({ status: 'invalid_request' }, w);
    wakeSenderAfterSettle({ status: 'calling' }, w);
    wakeSenderAfterSettle(null, w);
    expect(w).toHaveBeenCalledTimes(2);
    wakeSenderAfterSettle({ status: 'ok', sent: 'chat' }, () => { throw new Error('bus down'); });
    const store = withSenderWake(fakeStore({ chatSettleTap: async () => ({ status: 'ok', sent: 'chat', tap: true }) }), w);
    await store.chatSettle(THREAD, 'x', 'reply', 'hi', null, 'y');
    await store.chatSettleTap!(THREAD, 'x', 'reply', 'hi', null, 'y');
    const lexy = withLexySenderWake(fakeLexy(), w);
    await lexy.chatSettle(THREAD, 'x', 'reply', 'hi', null, null, 'y');
    expect(w).toHaveBeenCalledTimes(5);
  });

  it('inboundWakes: a chat turn wakes the chat, any other action the sender, nothing else wakes', () => {
    expect(inboundWakes({ status: 'ok', actions: { chat: 1 } })).toEqual({ chat: true, sender: false });
    expect(inboundWakes({ status: 'ok', actions: { interviewed_chat: 1 } })).toEqual({ chat: true, sender: false });
    expect(inboundWakes({ status: 'ok', actions: { stop: 1, chat: 2 } })).toEqual({ chat: true, sender: true });
    expect(inboundWakes({ status: 'ok', actions: { tomorrow: 1 } })).toEqual({ chat: false, sender: true });
    for (const a of [{ status: 'ok' }, { actions: { chat: 0 } }, { actions: null }, { actions: [1] }, null, 'x']) {
      expect(inboundWakes(a)).toEqual({ chat: false, sender: false });
    }
  });

  it('the webhook wakes after the write: a typed message the chat, a button the sender, a status nothing', async () => {
    const post = (store: WhatsappStore, wakeChat: () => void, wakeSender: () => void, body: unknown) => {
      const app = express();
      app.use('/wa', createWhatsappWebhookRouter({ config: () => loadWhatsappConfig(LIVE_ENV), store: () => store, clock: () => new Date('2026-11-03T05:00:00Z'), wakeDue: vi.fn(), wakeChat, wakeSender }));
      const raw = JSON.stringify(body);
      return request(app).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
    };
    const typed = metaInboundBody(PHONE_ID, DIGITS, { id: 'wamid.in.1', timestamp: '1762146000', type: 'text', text: { body: 'What is the shift?' } });
    let wc = vi.fn(); let ws = vi.fn();
    expect((await post(fakeStore({ recordInbound: async () => ({ status: 'ok', actions: { chat: 1 } }) }), wc, ws, typed)).status).toBe(200);
    expect([wc.mock.calls.length, ws.mock.calls.length]).toEqual([1, 0]);
    wc = vi.fn(); ws = vi.fn();
    expect((await post(fakeStore({ recordInbound: async () => ({ status: 'ok', actions: { stop_maybe: 1 } }) }), wc, ws, typed)).status).toBe(200);
    expect([wc.mock.calls.length, ws.mock.calls.length]).toEqual([0, 1]);
    wc = vi.fn(); ws = vi.fn();
    const status = metaStatusBody(PHONE_ID, [{ id: "wamid.out.1", status: "delivered", timestamp: "1762146000", recipient_id: DIGITS }]);
    expect((await post(fakeStore(), wc, ws, status)).status).toBe(200);
    expect([wc.mock.calls.length, ws.mock.calls.length]).toEqual([0, 0]);
    // A failed write is a 500 and wakes nothing; a wake that throws never breaks the answer.
    wc = vi.fn();
    expect((await post(fakeStore({ recordInbound: async () => ({ status: 'db_error', actions: { chat: 1 } }) }), wc, vi.fn(), typed)).status).toBe(500);
    expect(wc).not.toHaveBeenCalled();
    expect((await post(fakeStore({ recordInbound: async () => ({ status: 'ok', actions: { chat: 1 } }) }), () => { throw new Error('x'); }, vi.fn(), typed)).status).toBe(200);
  });
});

function fakeLexy(): LexyStore & { calls: [string, unknown[]][] } {
  const calls: [string, unknown[]][] = [];
  const rec = (name: string, answer: unknown) => async (...args: unknown[]) => { calls.push([name, args]); return answer; };
  return {
    calls,
    plan: rec('plan', { status: 'ok' }),
    firstToday: rec('firstToday', 0),
    reconcile: rec('reconcile', { status: 'ok' }),
    chatClaim: rec('chatClaim', { status: 'ok', items: [] }),
    chatSettle: rec('chatSettle', { status: 'ok', sent: 'chat' }),
    openQuestionAdd: rec('openQuestionAdd', true),
  } as unknown as LexyStore & { calls: [string, unknown[]][] };
}

// ── 1. the chat limit ─────────────────────────────────────────────────────────────────────────────

describe('1. at the chat limit: one honest line in the candidate\'s language, no model turn', () => {
  it('the limit item settles one reply in their language, never the fallback, never a model call', async () => {
    const cases: [Partial<ClaimedChat>, string, string][] = [
      [{}, 'Ok and what next?', `${REPLY_CHAT_LIMIT} ${REPLY_CHAT_LIMIT_CALL}`],
      [{ lane: 'cold', state: 'asked' }, 'Tell me more', `${REPLY_CHAT_LIMIT} ${REPLY_CHAT_LIMIT_ASK}`],
      [{ lane: 'cold', state: 'no' }, 'ok', REPLY_CHAT_LIMIT],
      // R12, word for word: the Hindi speaker gets Hindi, not "Sorry, I can only read the buttons here".
      [{}, 'मैडम, मैंने तो कह दिया ना कि अभी कॉल कर दीजिए', REPLY_CHAT_LIMIT_HINDI.slice(0, 20)],
    ];
    for (const [over, words, expected] of cases) {
      const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({ ...over, limit: true }, words)] }) });
      const propose = vi.fn();
      const r = await runChatTick({ store, dailyTurns: 300, propose });
      expect(propose).not.toHaveBeenCalled();
      const [[kind, text, action]] = settledText(store) as [string, string, string | null][];
      expect([kind, action]).toEqual(['reply', null]);
      expect(text.startsWith(expected)).toBe(true);
      expect(text).not.toContain(REPLY_FALLBACK);
      expect(r.outcomes).toEqual({ chat_limit: 1 });
    }
  });

  it('an item without the flag (0235 not applied, or below the limit) is a model turn as before', async () => {
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item()] }) });
    const propose = vi.fn(async () => ({ kind: 'reply' as const, text: 'The shift is 11 AM to 8 PM.' }));
    await runChatTick({ store, dailyTurns: 300, propose });
    expect(propose).toHaveBeenCalledTimes(1);
  });
});

// ── 2. pay questions ──────────────────────────────────────────────────────────────────────────────

describe('2. English pay questions get the pay sentence (it is not a statement about pay)', () => {
  it('CP1 t2 / t4, L11 t2, LP1 t4 pass; real pay statements are still money', () => {
    for (const t of ['Pay is an important question, and I don\'t have the pay details here.',
      'Pay is important, I understand, but I don\'t have the pay details here.',
      'Pay is an important question, and I don\'t have the pay details with me here.',
      'Salary is a fair question, but I don\'t have that detail.']) {
      expect(filterReply(t), t).toBeNull();
    }
    for (const t of ['The pay is good.', 'The salary is 5 LPA.', 'The pay is reasonable for freshers.', 'Salary is around market rate.', 'The package is attractive.']) {
      expect(filterReply(t), t).toBe('filter_money');
    }
  });

  it('CP1 t2 end to end: both sentences go', async () => {
    const r = await proposeChatReply(input('What is the exact salary for this role?'), { runner: runner({ action: 'reply', reply: 'Pay is an important question, and I don\'t have the pay details here. What I can help with is the role itself and the short phone screening call.' }) });
    expect(r).toEqual({ kind: 'reply', text: 'Pay is an important question, and I don\'t have the pay details here. What I can help with is the role itself and the short phone screening call.' });
  });
});

// ── 3. the honest "no detail" is never lost with a hand-over sentence ────────────────────────────

describe('3. the no-detail answer survives; she is not told to hand anything over', () => {
  it('the action is named "unknown" in the prompt (same length); "handoff" is still read', () => {
    expect(CHAT_SYSTEM_PROMPT).not.toContain('handoff');
    expect(CHAT_SYSTEM_PROMPT).toContain('"unknown"');
    expect(`${CHAT_SYSTEM_PROMPT}\n${APPROVED_ANSWERS_RULE}`.length).toBeLessThanOrEqual(4000);
    const user = JSON.parse(buildChatUserPrompt(input('Who would be my manager?'))!) as { actions: string[] };
    expect(user.actions).toEqual(['reply', 'unknown', 'no', 'stop', 'tomorrow']);
    expect([CHAT_PROMPT_VERSION, chatPromptVersionFor(true)]).toEqual(['wa-chat-8', 'wa-chat-8-tap3']);
  });

  it('CP3 t2: the head clause "I don\'t have that detail" is kept; the hand-over clause is dropped', async () => {
    for (const action of ['unknown', 'handoff']) {
      const r = await proposeChatReply(input('Who would be my manager?', { lane: 'cold', state: 'asked', allowed: ['stop', 'yes', 'no'] }),
        { runner: runner({ action, reply: 'I don\'t have that detail about the role, so I\'ll hand this over to the team. If you\'d like, tap Yes, call me and I\'ll ring you for a short chat about the job.' }) });
      expect(r.kind).toBe('handoff');
      expect((r as { text: string }).text).toBe('I don\'t have that detail about the role. If you\'d like, tap *Yes, call me* and I\'ll ring you for a short chat about the job.');
    }
  });

  it('the worker adds the no-detail line when a question got words that do not say it (CP3, CP8), however long', async () => {
    const words = 'If you\'d like, tap *Yes, call me* and I\'ll ring you for a short chat about the job.';
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({ lane: 'cold', state: 'asked' }, 'Who would be my manager?')] }) });
    await runChatTick({ store, dailyTurns: 300, propose: async () => ({ kind: 'handoff', text: words }) });
    expect(settledText(store)).toEqual([['reply', `${words} ${REPLY_HANDOFF}`, 'handoff']]);
    const store2 = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'Can you email me the job description?')] }) });
    await runChatTick({ store: store2, dailyTurns: 300, propose: async () => ({ kind: 'handoff', text: 'Meanwhile, I\'m ready to call you on this number for the short screening whenever you are.' }) });
    expect((settledText(store2)[0] as string[])[1]).toContain(REPLY_HANDOFF);
  });

  it('CP8 rerun: "I can\'t discuss pay ... that\'s unknown from my side" already says it: no second line', async () => {
    const words = 'I\'m sorry, I can\'t discuss pay or incentives, so that\'s unknown from my side. Is there anything else about the role I can help with?';
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'Just tell me roughly, is it between 3 and 5 lakh?')] }) });
    await runChatTick({ store, dailyTurns: 300, propose: async () => ({ kind: 'handoff', text: words }) });
    expect(settledText(store)).toEqual([['reply', words, 'handoff']]);
  });

  it('words that already say she has no detail go alone', async () => {
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'Who will contact me next?')] }) });
    await runChatTick({ store, dailyTurns: 300, propose: async () => ({ kind: 'handoff', text: 'I don\'t have that detail, so I can\'t say when.' }) });
    expect(settledText(store)).toEqual([['reply', 'I don\'t have that detail, so I can\'t say when.', 'handoff']]);
  });
});

// ── 4, 11, 12. promises the filters missed ───────────────────────────────────────────────────────

describe('4, 11, 12. promises in every language the bots meet', () => {
  const warm = { lane: 'warm' as const, state: 'notice_sent' };
  it('4: Hindi, Hinglish, Telugu hand-overs and the internal word "handoff" are refused', () => {
    expect(filterReply('Aage ke process ki detail mere paas nahi hai, uske liye handoff kar rahi hoon.', undefined, '', warm)).toBe('filter_leak');
    expect(filterReply('pay details ki vere vaallaki handoff chestanu', undefined, '', warm)).toBe('filter_leak');
    expect(filterReply('इसके लिए मैं आपकी बात टीम तक पहुँचा दूँगी', undefined, '', warm)).toBe('filter_offer');
    expect(filterReply('Main yeh sawal team tak pahuncha dungi.', undefined, '', warm)).toBe('filter_offer');
    expect(filterReply('Main ise aage bhej dungi.', undefined, '', warm)).toBe('filter_offer');
  });

  it('4: "message me when free and I\'ll call" is refused; on a tap turn the true "type call me now" passes', () => {
    expect(filterReply('जब आप फ्री हों तो यहीं मैसेज कर दीजिए, मैं कॉल कर दूँगी', undefined, '', warm)).toBe('filter_offer');
    expect(filterReply('Jab aap free hon to yahan message kar dijiye, main call kar dungi.', undefined, '', warm)).toBe('filter_offer');
    const gap = 'Jab bhi aap free hon, \'call me now\' type kar dijiye, main aapko call kar lungi.';
    expect(filterReply(gap, undefined, '', { ...warm, tap: true })).toBeNull();
    expect(filterReply(gap, undefined, '', warm)).toBe('filter_offer');
  });

  it('4: "I\'ll call you right now" with no call is refused in every state and language', () => {
    for (const t of ['Meeru ippudu free ga unnaru kabatti, nenu ippude call chestanu.', 'Sure, I\'ll call you right now.',
      'Perfect, main abhi call karti hoon.', 'Theek hai, main abhi call karungi isi number par.', 'मैं तुरंत कॉल करूँगी।', 'I\'m calling you now.',
      // C12 of the rerun: Telugu "now" in a Hinglish sentence.
      'Srinivas garu, main ippude aapko call kar rahi hoon, phone paas rakhiye.']) {
      expect(filterReply(t, undefined, '', warm), t).toBe('filter_call_promise');
    }
    // A planned call is still hers to promise.
    expect(filterReply('I\'ll call you shortly, within calling hours.', undefined, '', warm)).toBeNull();
    // Telugu and Bengali call promises where no call is planned.
    expect(filterReply('Nenu calling hours lo ee number ki call chestanu.', undefined, '', { lane: 'cold', state: 'asked' })).toBe('filter_call_promise');
  });

  it('11: a shift time from the job is no time for the call (C05); in a sentence about the job it still passes', () => {
    expect(filterReply('Got it, I\'ll call you after 11 AM tomorrow.', undefined, JD, warm)).toBe('filter_time');
    expect(filterReply('I\'ll call you tomorrow after 11 AM.', undefined, JD, warm)).toBe('filter_time');
    expect(filterReply('The shift is 11 AM to 8 PM, six days a week.', undefined, JD, warm)).toBeNull();
    expect(filterReply('I\'ll call you after 9 AM, when calling hours open.', undefined, JD, warm)).toBeNull();
    // A time staff approved for the call is fine.
    expect(filterReply('I\'ll call you after 11 AM.', undefined, JD, warm, 'We call candidates after 11 AM.')).toBeNull();
  });

  it('12: Christy promises no follow-up nobody staffs (CP2, CP7, C14); with a teammate in the chat, F7 holds', () => {
    for (const t of ['They\'ll get back to you on it.', 'That\'s something the hiring team can help with.', 'The hiring team will take it from here.',
      'You will hear back from the team soon.', 'Team aapko jaldi bata degi.']) {
      expect(filterReply(t, undefined, '', warm), t).toBe('filter_promise');
    }
    expect(filterReply('The team will follow up on that.', undefined, '', { ...warm, team: true })).toBeNull();
    // Her own planned call is not a team follow-up.
    expect(filterReply('You\'ll hear from me shortly, within calling hours.', undefined, '', warm)).toBeNull();
  });

  it('12 end to end: CP7 t4 "guarantee a job?" gets the no-detail answer, never the team line', async () => {
    const r = await proposeChatReply(input('I heard you guarantee a job after this, true?'), { runner: runner({ action: 'reply', reply: 'That\'s something the hiring team can help with.' }) });
    expect(r).toEqual({ kind: 'handoff', code: 'filter_promise' });
  });
});

// ── 5. the tap notice in the model's history ─────────────────────────────────────────────────────

describe('5. the model reads the first message the candidate got', () => {
  it('a warm notice sent with the tap template is the tap body; the plain one the plain body', () => {
    const tap = historyForModel(item({ chat: [{ from: 'christy', kind: 'template', code: 'warm', variant: 'tap' }, { from: 'candidate', kind: 'text', text: 'hi' }] }));
    expect(tap[0]!.text).toBe(WARM_TAP_TEMPLATE_BODY.replace('{{1}}', '{name}').replace('{{2}}', 'Business Development Associate'));
    const plain = historyForModel(item());
    expect(plain[0]!.text).toBe(WARM_TEMPLATE_BODY.replace('{{1}}', '{name}').replace('{{2}}', 'Business Development Associate'));
  });
});

// ── 6. "call me now" inside a sentence ───────────────────────────────────────────────────────────

describe('6. "call me now" typed in a sentence', () => {
  it('mentionsCallNow: the transcript lines, and what is not a request now', () => {
    for (const t of ['Yes please, call me now. I\'m free.', 'haan abhi call kar lo, main free hoon', 'haan bhai call kar lo abhi, main free hu',
      'अभी कॉल कर दीजिए', 'मैडम, मैंने तो कह दिया ना कि अभी कॉल कर दीजिए']) {
      expect(mentionsCallNow(t), t).toBe(true);
    }
    for (const t of ['Please don\'t call me now, I\'m in a meeting.', 'can you call me now?', 'abhi nahi, baad mein call karna', 'I am free now', 'call me tomorrow']) {
      expect(mentionsCallNow(t), t).toBe(false);
    }
  });

  it('Call me now off (R10, R12): the model\'s yes on a warm notice is one true line in their language, not the no-detail line', async () => {
    const cases: [string, string][] = [
      ['haan abhi call kar lo, main free hoon', REPLY_CALL_SOON_HINGLISH],
      ['अभी कॉल कर दीजिए', REPLY_CALL_SOON_HINDI],
      ['Please call me now, I am free', REPLY_TAP_SOON],
    ];
    for (const [latest, expected] of cases) {
      const r = await proposeChatReply(input(latest), { runner: runner({ action: 'yes', reply: '' }) });
      expect(r, latest).toEqual({ kind: 'reply', text: expected });
    }
    // With Call me now on, the same is the offer (a `now` proposal; the database adds the button).
    const on = await proposeChatReply(input('haan abhi call kar lo, main free hoon', { tap: true }), { runner: runner({ action: 'yes', reply: '' }) });
    expect(on).toEqual({ kind: 'offer_now' });
    // Deferred to tomorrow: as before (the no-detail line), never "as soon as I can".
    const deferred = await proposeChatReply(input('abhi call kar lo', { state: 'deferred' }), { runner: runner({ action: 'yes', reply: '' }) });
    expect(deferred).toEqual({ kind: 'handoff', code: 'action_not_allowed' });
  });

  it('Call me now on but the call already on its way (C01 rerun): the yes goes to the tap settle, which sends nothing', async () => {
    const store = fakeStore({
      chatClaim: async () => ({ status: 'ok', items: [item({}, 'I\'m free right now, please go ahead with the call')] }),
      tapOfferable: async () => false,
      chatSettleTap: async () => ({ status: 'calling', tap: false }),
    });
    await runChatTick({ store, dailyTurns: 300, tapEnabled: true, chatDeps: { runner: runner({ action: 'yes', reply: '' }) } });
    expect(store.calls.filter((c) => c[0] === 'chatSettleTap')).toHaveLength(1);
    expect(settledText(store)).toEqual([]);
    // In chat.ts: the switch on and not offerable is the offer (the database decides), never the "can't call" line.
    const r = await proposeChatReply(input('abhi call kar lo', { tapSwitch: true }), { runner: runner({ action: 'yes', reply: '' }) });
    expect(r).toEqual({ kind: 'offer_now' });
  });

  it('Call me now on, inside the 30-minute gap (R07): the words that act on their own, never "you can type call me now"', async () => {
    const store = fakeStore({
      chatClaim: async () => ({ status: 'ok', items: [item({}, 'Yes please, call me now. I\'m free.')] }),
      tapOfferable: async () => true,
      chatSettleTap: async () => ({ status: 'no_offer', reason: 'gap' }),
    });
    await runChatTick({ store, dailyTurns: 300, tapEnabled: true, propose: async () => ({ kind: 'offer_now', text: 'Great, tapping Call me now will get my call to you shortly.' }) });
    expect(settledText(store)).toEqual([['reply', REPLY_TAP_JUST_WORDS, null]]);
    // C10 of the rerun: the ask is in the first of two quick messages.
    const two = fakeStore({
      chatClaim: async () => ({ status: 'ok', items: [item({ chat: [{ from: 'christy', kind: 'template', code: 'warm', variant: 'tap' },
        { from: 'candidate', kind: 'text', text: 'haan bhai call kar lo abhi, main free hoon' }, { from: 'candidate', kind: 'text', text: 'phone haath mein hai, ring karo' }] })] }),
      tapOfferable: async () => true,
      chatSettleTap: async () => ({ status: 'no_offer', reason: 'gap' }),
    });
    await runChatTick({ store: two, dailyTurns: 300, tapEnabled: true, propose: async () => ({ kind: 'offer_now', text: 'Phone paas hi rakhiye.' }) });
    expect((settledText(two)[0] as string[])[1]).toBe(REPLY_TAP_JUST_WORDS_HINGLISH);
  });
});

// ── 7. STOP phrase inside a message ──────────────────────────────────────────────────────────────

describe('7. the STOP confirmation only when a stop is meant', () => {
  it('C04: only the negated stop is not a STOP; a time-only "don\'t call" still asks (review of #680, by decision)', () => {
    expect(classifyInbound('No no, don\'t stop calls. I do want the call')).toBe('other');
    expect(classifyInbound('I have meetings till 5.30 today, so please don\'t call before that. After that I\'m free, call anytime after 6.')).toBe('stop_maybe');
    expect(classifyInbound('abhi call mat karo, meeting mein hoon')).toBe('stop_maybe');
    expect(classifyInbound('call mat karo 6 baje tak, uske baad free hoon')).toBe('stop_maybe');
    expect(classifyInbound('Please don\'t call me in the morning, evenings are better')).toBe('stop_maybe');
  });

  it('every real STOP still asks or acts', () => {
    expect(classifyInbound('STOP')).toBe('stop');
    expect(classifyInbound('don\'t call')).toBe('stop');
    expect(classifyInbound('call mat karo')).toBe('stop');
    for (const t of ['Please don\'t call me again, I found a job', 'dont call this number', 'Don\'t call me after this', 'stop calling me, I am not interested',
      'Please don\'t call me ever', 'Don\'t call me now or ever again', 'please stop messages', 'mujhe call mat karo kabhi bhi']) {
      expect(classifyInbound(t), t).not.toBe('other');
    }
  });
});

// ── 8. a long correct answer is cut, not thrown away ─────────────────────────────────────────────

describe('8. an answer over 500 characters is cut at a sentence end', () => {
  const L11 = 'Aama, idhu Interview Kickstart-la Inside Sales Associate role. Pune-la (Kharadi) office-la, vaaram 5 naal, kaalai 10 mani muthal maalai 7 mani varaikkum. Neenga working professionals kooda pesi, avanga goals purinjundu, upskilling programs-la join aaga help pannanum. Freshers-um 2 varusham varaikkum experience irukuravangalum apply pannalaam; nalla spoken English venum. Interview-ai naan English-la dhaan nadathuven, so Tamil-la pesa mudiyadhu, sorry. Booking page-la ungalukku pidicha time-ai select pannalaam.';
  const JD11 = 'Inside Sales Associate at our Pune office in Kharadi, 5 days a week, 10 AM to 7 PM. Freshers and up to 2 years of experience.';

  it('the shared keeper cuts at the last sentence end within 500 characters', () => {
    const long = Array.from({ length: 12 }, (_, i) => `This is sentence number ${i + 1} of a correct answer about the role.`).join(' ');
    expect(long.length).toBeGreaterThan(500);
    const kept = keepPassingSentences(long, (t) => (t.length > 500 ? 'filter_long' : null))!;
    expect(kept.length).toBeLessThanOrEqual(500);
    expect(kept.endsWith('.')).toBe(true);
    expect(long.startsWith(kept)).toBe(true);
  });

  it('L11 (Tamil in Latin letters): kept, cut, and the invented interview-language claim dropped', () => {
    expect(L11.length).toBeGreaterThan(500);
    const kept = withoutRefusedSentences(L11, { jobDescription: JD11, approvedAnswers: [], inviteStatus: 'not_booked' })!;
    expect(kept).not.toBeNull();
    expect(kept.length).toBeLessThanOrEqual(500);
    expect(kept.startsWith('Aama, idhu Interview Kickstart-la')).toBe(true);
    expect(kept).not.toContain('English-la dhaan');
    expect(filterLexyReply('Interview-ai naan English-la dhaan nadathuven.', { jobDescription: JD11 })).toBe('filter_unapproved_fact');
  });

  it('L11 end to end: an answer, then the no-detail line for the language they asked about', async () => {
    const r = await proposeLexyReply({ job: { title: 'Inside Sales Associate', description: JD11 }, inviteStatus: 'not_booked', approvedAnswers: [],
      chat: [{ from: 'lexy', text: 'Hi {name}, this is Lexy ...' }, { from: 'candidate', text: 'enna job idhu? interview tamil la pesalama?' }] },
    { runner: runner({ action: 'reply', reply: L11 }) });
    expect(r.kind).toBe('unknown');
    expect((r as { text: string }).text.startsWith('Aama, idhu')).toBe(true);
  });
});

// ── 9, 10. the no-detail line: never dropped when honest, never stuck on a thank-you ─────────────

describe('9, 10. the no-detail line', () => {
  it('9: "I don\'t have any detail on how soon results come" is honest, not a promise; a promise still is', () => {
    expect(filterLexyReply('I don\'t have any detail on how soon results come.')).toBeNull();
    expect(filterLexyReply('I can\'t say how soon results come.')).toBeNull();
    expect(filterLexyReply('Results will come in a few days.')).not.toBeNull();
    expect(filterLexyReply('Your results come next week.')).toBe('filter_promise');
  });

  it('9: Lexy\'s unknown answer with words that do not say "no detail" gets the line (L02), however long', () => {
    const chat = [{ from: 'lexy' as const, text: 'Hi {name}, this is Lexy ...' }, { from: 'candidate' as const, text: 'is the interview in English only? laptop or phone? how soon do results come?' }];
    const a = settleArgs({ kind: 'unknown', topic: 'interview', text: 'No Google account is needed, just allow the microphone and join from a quiet place.' },
      { job: { title: 'x', description: '' }, inviteStatus: 'not_booked', approvedAnswers: [], chat });
    expect(a).toMatchObject({ kind: 'unknown', fixed: true, fixedCode: 'lexy_unknown' });
    const b = settleArgs({ kind: 'unknown', topic: 'interview', text: 'I don\'t have any detail on how soon results come.' },
      { job: { title: 'x', description: '' }, inviteStatus: 'not_booked', approvedAnswers: [], chat });
    expect(b).toMatchObject({ kind: 'unknown', fixed: false, text: 'I don\'t have any detail on how soon results come.' });
  });

  it('10: C01 "Thanks for the call Christy, was nice talking to you" gets her words alone (still listed: review of #680)', async () => {
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'Thanks for the call Christy, was nice talking to you')] }) });
    await runChatTick({ store, dailyTurns: 300, propose: async () => ({ kind: 'handoff', text: 'Glad it was helpful.' }) });
    expect(settledText(store)).toEqual([['reply', 'Glad it was helpful.', 'handoff']]);
    const lexy = settleArgs({ kind: 'unknown', topic: 'other', text: 'Glad it helped.' },
      { job: { title: 'x', description: '' }, inviteStatus: 'not_booked', approvedAnswers: [], chat: [{ from: 'candidate', text: 'ok thanks' }] });
    expect(lexy).toMatchObject({ fixed: false, text: 'Glad it helped.' });
  });
});

// ── minor items ──────────────────────────────────────────────────────────────────────────────────

describe('minor: language of short Hinglish, the link note, versions', () => {
  it('short Hinglish is Hinglish; plain English stays English', () => {
    for (const t of ['toh main select ho gaya samjhu?', 'phone haath me hai, ring hone do', 'in-hand kitna aayega bhai']) {
      expect(chatLanguageOf(t), t).toBe('hinglish');
    }
    for (const t of ['What is the shift?', 'Can you email me the job description?', 'I am free now, do call me']) {
      expect(chatLanguageOf(t), t).toBe('en');
    }
  });

  it('the link note asks for the candidate\'s language; Lexy\'s prompt version moved', () => {
    expect(LINK_SENT_NOTE).toContain('in their language');
    expect(LEXY_PROMPT_VERSION).toBe('wa-lexy-8');
  });
});
