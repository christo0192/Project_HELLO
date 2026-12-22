/**
 * Review of #680 (the WhatsApp simulation fixes of 2026-12-22): the findings B1, M1 to M4 and the minors, each
 * with the review's own inputs. STOP and do-not-call are never weakened: every message that was a STOP or a STOP
 * confirmation before #680 still is, except a stop word negated by the word right before it ("don't stop calls").
 * The buttons after the limit line are proven on real rows in app/supabase/tests/whatsapp_sim_fixes_assert.sql
 * (S6). All data here is invented.
 */
import { describe, expect, it, vi } from 'vitest';
import { candidateAsked, filterReply, proposeChatReply, type ChatInput } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { classifyInbound, mayAskForNoCalls, mentionsCallNow, type InboundClass } from '../integrations/whatsapp/classify.js';
import { filterLexyReply } from '../integrations/whatsapp/lexy-chat.js';
import { settleArgs } from '../integrations/whatsapp/lexy-chat-worker.js';
import type { ClaimedChat, ClaimedMessage, Json, WhatsappStore } from '../integrations/whatsapp/store.js';
import {
  REPLY_ALREADY_NO,
  REPLY_ALREADY_YES,
  REPLY_CHAT_LIMIT,
  REPLY_CHAT_LIMIT_CALL,
  REPLY_CHAT_LIMIT_HINDI,
  REPLY_CHAT_LIMIT_HINGLISH,
  REPLY_HANDOFF,
  REPLY_TAP_SOON,
  chatLimitText,
  tapOfferText,
} from '../integrations/whatsapp/texts.js';

const THREAD = '7a000000-0000-4000-8000-0000000000d1';
const JD = 'Business Development Associate at our Bengaluru office in HSR Layout, work from office 6 days a week, 11 AM to 8 PM. The role has a hand-off between day and night teams.';
const warm = { lane: 'warm' as const, state: 'notice_sent' };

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

function item(over: Partial<ClaimedChat> = {}, ...candidate: string[]): ClaimedChat {
  return {
    thread_id: THREAD, lane: 'warm', state: 'notice_sent', claimed_at: '2026-11-03T05:00:00.000Z',
    job_title: 'Business Development Associate', job_description: JD, deferrals_left: 2,
    chat: [{ from: 'christy', kind: 'template', code: 'warm' },
      ...(candidate.length > 0 ? candidate : ['What is the shift?']).map((text) => ({ from: 'candidate' as const, kind: 'text', text }))],
    ...over,
  };
}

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

const settled = (store: { calls: [string, unknown[]][] }) => store.calls.filter((c) => c[0] === 'chatSettle').map((c) => [c[1][2], c[1][3], c[1][4]]);

// ── B1, M3: STOP is main's, except the narrow negated form ───────────────────────────────────────

describe('B1, M3: every STOP request classifies as before #680', () => {
  // The review's 64 real stop requests (stopcheck.mts and stop2.mts), with what main gives them.
  const REAL_STOPS: ReadonlyArray<readonly [string, InboundClass]> = [
    ['I am not interested, stop calling me', 'stop_maybe'], ['Not interested. Stop calling', 'stop_maybe'],
    ["No I'm not interested, please stop messaging me", 'stop_maybe'], ['Not now, stop calling', 'stop_maybe'],
    ['Can you stop calling me now', 'stop_maybe'], ['No more calls now please', 'stop_maybe'],
    ["From now on don't call me", 'stop_maybe'], ["Don't call me now onwards", 'stop_maybe'],
    ["Today onwards don't call me", 'stop_maybe'], ['Please do not call me in the future', 'stop_maybe'],
    ['Do not call me in the future, I have joined another company', 'stop_maybe'], ['Dont call me today or any day', 'stop_maybe'],
    ['abhi se call mat karna', 'stop_maybe'], ['Abhi se mujhe call mat karo', 'stop_maybe'],
    ['Kindly stop calling me at the earliest', 'stop_maybe'], ['I told you not to call, stop calling me', 'stop_maybe'],
    ['I am not looking for job, dont call me', 'stop_maybe'], ['please dont call me', 'stop'], ['dont call me again', 'stop'],
    ['stop', 'stop'], ['STOP', 'stop'], ['Stop calling me', 'stop'], ['mujhe call mat karo', 'stop'],
    ['call mat karo yaar, interest nahi hai', 'stop_maybe'], ['कृपया मुझे कॉल मत करो', 'stop_maybe'],
    ['मुझे नौकरी नहीं चाहिए कॉल मत करो', 'stop_maybe'], ['Bhai call band karo', 'stop'],
    // Not a STOP on main either (no confirmation phrase); the chat's model proposes the confirmation.
    ['Pls dnt call me', 'other'],
    ['plz stop callng me', 'stop_maybe'], ['unsubscribe', 'stop'], ['Remove my number from your list', 'stop_maybe'],
    ['Stop sending messages', 'stop'], ["Please don't contact me, not interested", 'stop_maybe'],
    ["I said no. Don't call me ever", 'stop_maybe'], ['Dont disturb me', 'stop'], ['baar baar call mat karo', 'stop_maybe'],
    ['aaj ke baad call mat karna', 'stop_maybe'], ['Not interested, dont call', 'stop_maybe'],
    ['No need, do not call me now or later', 'stop_maybe'], ['Why do you keep calling? stop it', 'stop_maybe'],
    ['Never call me', 'stop'], ['No, never call this number', 'stop_maybe'], ["Please don't call me anymore", 'stop_maybe'],
    ['I am not interested. Do not call', 'stop_maybe'], ['nahi chahiye, band karo', 'stop_maybe'], ['नहीं चाहिए, बंद करो', 'stop_maybe'],
    ['Mat karo call', 'stop'], ['Stop it now', 'stop_maybe'],
    ['Bas karo na, stop calling me', 'stop_maybe'], ['Please na stop messaging', 'stop_maybe'],
    ['Main interested nahi hoon, call band karo', 'stop_maybe'], ['नहीं चाहिए, कॉल बंद करो', 'stop_maybe'],
    ['Interested nahi hu. Ab call mat karna', 'stop_maybe'], ["I'm not interested anymore, stop calling", 'stop_maybe'],
    ['Not interested, no more calls now', 'stop_maybe'], ['Today onwards no more messages please', 'stop_maybe'],
    ['abhi se message mat karo', 'stop_maybe'], ['From now, do not contact me', 'stop_maybe'],
    ['Not looking for job now. Stop messaging me', 'stop_maybe'], ['Already joined other company, do not call me in future', 'stop_maybe'],
    ['I am busy now and not interested, dont call', 'stop_maybe'], ['Nahi chahiye job, phone mat karo abhi', 'stop_maybe'],
    ['Kal se call mat karna', 'stop_maybe'], ['dont message me now on', 'stop_maybe'],
  ];
  it('the 64 real stop requests', () => {
    expect(REAL_STOPS).toHaveLength(64);
    for (const [t, expected] of REAL_STOPS) expect(classifyInbound(t), t).toBe(expected);
  });

  it('the review\'s 19 regressions are STOP confirmations again', () => {
    for (const t of ['I am not interested, stop calling me', 'Not interested. Stop calling', "No I'm not interested, please stop messaging me",
      'Not now, stop calling', 'Bas karo na, stop calling me', 'Please na stop messaging', 'नहीं चाहिए, बंद करो',
      "From now on don't call me", "Don't call me now onwards", "Today onwards don't call me", 'abhi se call mat karna',
      'Can you stop calling me now', 'No more calls now please', 'Not interested, no more calls now', 'Dont call me today or any day',
      'No need, do not call me now or later', 'Nahi chahiye job, phone mat karo abhi', 'Please do not call me in the future',
      'Do not call me in the future, I have joined another company']) {
      expect(classifyInbound(t), t).toBe('stop_maybe');
    }
  });

  it('a "don\'t call" that only names a time still asks (M3, by decision)', () => {
    for (const t of ["please don't call before 5.30", "I have meetings till 5.30 today, so please don't call before that. After that I'm free, call anytime after 6.",
      "Don't call me after 6 pm, I'm at work", 'abhi call mat karo, meeting mein hoon', 'call mat karo 6 baje tak', "Don't call me now, call me at 5",
      'Please don\'t call me in the morning, evenings are better', 'aaj call mat karna', 'अभी कॉल मत करो, मीटिंग में हूँ']) {
      expect(classifyInbound(t), t).toBe('stop_maybe');
    }
  });

  it('the narrow negated form is not a STOP: English, Hinglish, Hindi', () => {
    for (const t of ["No no, don't stop calls", "No no, don't stop calls. I do want the call", 'do not stop calling me', "Please don't stop calling me",
      'Dont stop the calls please', 'call mat band karo', 'Call mat band karna, main interested hoon', 'कॉल मत बंद करो', 'कॉल मत बंद करना, मुझे नौकरी चाहिए']) {
      expect(classifyInbound(t), t).toBe('other');
    }
    // Negator after the stop word: no STOP phrase on main either.
    for (const t of ['call band mat karo', 'कॉल बंद मत करो']) expect(classifyInbound(t), t).toBe('other');
  });

  it('only the word right before, with nothing but a space between: everything else still asks', () => {
    for (const t of ["Don't. Stop calling", 'Not. Stop calling me', 'nahi, band karo', 'नहीं, बंद करो', 'never stop calling me', 'Please na stop messaging',
      "Don't stop calls, but stop messages", "Don't, please stop calling", 'Mat, band karo call', 'No no dont stop calls, but dont call me again',
      'Not stop calling, stop messaging', 'I said dont, stop calling me']) {
      expect(classifyInbound(t), t).not.toBe('other');
    }
  });

  it('at least 30 messages that are no STOP stay as they were', () => {
    const NON_STOPS = ['Call me after 6', 'What is the salary?', 'Is this job remote?', 'Can you call me now', "Yes please, call me now. I'm free.",
      'Is the shift at night?', 'I am busy now, call tomorrow', 'Thank you', 'Who are you?', 'Are you an AI?', 'Where is the office?',
      'Please share the JD', 'I am in a meeting, will reply later', 'Call me in the evening please', 'Is it work from home',
      'How many rounds are there', 'Kya salary hai?', 'Office kahan hai', 'Shift kitne baje se hai', 'Mujhe job chahiye',
      'Main free hoon, call karo abhi', 'नौकरी के बारे में बताइए', 'वेतन कितना है?', 'I am at the bus stop, will reply soon',
      'nonstop meetings today', 'block', "I'm in a meeting block till 5", 'What is the joining date', 'Do you provide cab',
      'Any bond period', 'I have one more question', 'Sounds good, thanks Christy'];
    expect(NON_STOPS.length).toBeGreaterThanOrEqual(30);
    for (const t of NON_STOPS) expect(classifyInbound(t), t).toBe('other');
  });
});

// ── M1: an unanswered question is always listed; "asked" reads every new message ─────────────────

describe('M1: the listing never depends on candidateAsked; it only picks the no-detail line', () => {
  it('candidateAsked: the review\'s forms without a question word', () => {
    for (const t of ['salary details pls', 'Is this remote', 'Is it work from home', 'Office address', 'Need the JD', 'Do you provide cab',
      'Joining date', 'pls tell salary', 'Any bond period', 'What is the salary?', 'package batao']) {
      expect(candidateAsked(t), t).toBe(true);
    }
    for (const t of ['Thank you', 'ok', 'Thanks for the call Christy, was nice talking to you', 'Thanks for the details', 'Please try after 6:30 hi']) {
      expect(candidateAsked(t), t).toBe(false);
    }
  });

  it('a question without a question word gets her words and the no-detail line, listed for staff', async () => {
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'salary details pls')] }) });
    await runChatTick({ store, dailyTurns: 300, propose: async () => ({ kind: 'handoff', code: 'filter_money', text: 'The role is in our Bengaluru office.' }) });
    expect(settled(store)).toEqual([['reply', `The role is in our Bengaluru office. ${REPLY_HANDOFF}`, 'handoff']]);
  });

  it('the question in an earlier quick message counts ("What\'s the salary?" then "pls")', async () => {
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, "What's the salary?", 'pls')] }) });
    await runChatTick({ store, dailyTurns: 300, propose: async () => ({ kind: 'handoff', text: 'It is a full-time role.' }) });
    expect(settled(store)).toEqual([['reply', `It is a full-time role. ${REPLY_HANDOFF}`, 'handoff']]);
  });

  it('after a thank-you her words go alone, and the turn is still listed', async () => {
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'Thank you')] }) });
    await runChatTick({ store, dailyTurns: 300, propose: async () => ({ kind: 'handoff', text: 'Happy to help.' }) });
    expect(settled(store)).toEqual([['reply', 'Happy to help.', 'handoff']]);
  });

  it('Lexy reads every new message too', () => {
    const chat = [{ from: 'lexy' as const, text: 'Hi {name}, this is Lexy ...' }, { from: 'candidate' as const, text: 'Office address' }, { from: 'candidate' as const, text: 'pls' }];
    const a = settleArgs({ kind: 'unknown', topic: 'other', text: 'The interview is online.' }, { job: { title: 'x', description: '' }, inviteStatus: 'not_booked', approvedAnswers: [], chat });
    expect(a).toMatchObject({ kind: 'unknown', fixed: true, fixedCode: 'lexy_unknown', text: 'The interview is online.' });
  });
});

// ── M2: the Call me now offer only when the candidate asked for the call now ─────────────────────

describe('M2: a model yes with no words is the offer only when the candidate asked for the call now', () => {
  it('"ok sure", "fine": never the offer or the "can\'t call this minute" line (switch on, off, or not offerable)', async () => {
    for (const latest of ['ok sure', 'fine', 'Sounds good']) {
      for (const over of [{ tap: true }, { tapSwitch: true }, {}] as Partial<ChatInput>[]) {
        const r = await proposeChatReply(input(latest, over), { runner: runner({ action: 'yes', reply: '' }) });
        expect(r, `${latest} ${JSON.stringify(over)}`).toEqual({ kind: 'handoff', code: 'action_not_allowed' });
      }
    }
    // Already yes (cold): as on main, the "I'll call you within calling hours" line.
    const yes = await proposeChatReply(input('ok', { lane: 'cold', state: 'yes', allowed: ['stop', 'no', 'tomorrow'] }), { runner: runner({ action: 'yes', reply: '' }) });
    expect(yes).toEqual({ kind: 'reply', text: REPLY_ALREADY_YES });
  });

  it('the candidate asked for the call now: the offer (switch on) or the true "as soon as I can" line (off)', async () => {
    expect(await proposeChatReply(input('Please call me now, I am free', { tap: true }), { runner: runner({ action: 'yes', reply: '' }) })).toEqual({ kind: 'offer_now' });
    expect(await proposeChatReply(input('Please call me now, I am free'), { runner: runner({ action: 'yes', reply: '' }) })).toEqual({ kind: 'reply', text: REPLY_TAP_SOON });
  });

  it('the yes-to-button path end to end: the offer goes through the tap settle with the button text', async () => {
    const store = fakeStore({
      chatClaim: async () => ({ status: 'ok', items: [item({}, "I'm free right now, please go ahead with the call")] }),
      tapOfferable: async () => true,
      chatSettleTap: async () => ({ status: 'ok', sent: 'chat', tap: true }),
    });
    const r = await runChatTick({ store, dailyTurns: 300, tapEnabled: true, chatDeps: { runner: runner({ action: 'yes', reply: '' }) } });
    const taps = store.calls.filter((c) => c[0] === 'chatSettleTap');
    expect(taps).toHaveLength(1);
    expect(taps[0]![1][3]).toBe(tapOfferText('en'));
    expect(r.outcomes).toEqual({ chat_tap: 1 });
    // "ok sure" on the same thread: no tap settle, no button.
    const plain = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'ok sure')] }), tapOfferable: async () => true, chatSettleTap: async () => ({ status: 'ok', tap: true }) });
    await runChatTick({ store: plain, dailyTurns: 300, tapEnabled: true, chatDeps: { runner: runner({ action: 'yes', reply: '' }) } });
    expect(plain.calls.filter((c) => c[0] === 'chatSettleTap')).toHaveLength(0);
  });
});

// ── M4: no follow-up nobody staffs; her own planned call is still hers ───────────────────────────

describe('M4: Christy\'s contact-promise check', () => {
  it('the review\'s lines and their near forms are refused', () => {
    for (const t of ['Someone from our side will reach out.', 'The recruiter will get in touch with you.', "I'll let the team know about this.",
      'Team ko inform kar dungi.', 'Aapko jaldi update mil jayega.', 'You will be updated soon.', 'aapka note dhyan mein rakhungi',
      'Someone from the hiring team will contact you.', 'Our HR team will get in touch.', 'A recruiter from our side will get back to you soon.',
      "You'll be informed soon.", 'Main HR ko inform kar dungi.', "I'll keep that in mind.", 'Aapko jawab mil jayega.', 'आपकी बात ध्यान में रखूँगी।',
      'The team will be in touch.']) {
      expect(filterReply(t, undefined, JD, warm), t).toMatch(/^filter_(promise|offer)$/);
    }
  });

  it('her own true statements about her planned call pass (at least 10)', () => {
    const HONEST = ["I'll call you within calling hours.", "I'll call you soon to talk about the role.", "On the call I'll explain the role and the next step.",
      "You'll get a call from me within calling hours.", "You'll hear from me shortly, within calling hours.", 'Main aapko calling hours mein call karungi.',
      'मैं आपको कॉलिंग के समय में कॉल करूँगी।', "I don't have that detail right now, but I can help with questions about the role or the next step.",
      'We can talk about it when I call you.', 'When I call, we can go over the role together.', 'The team works from the Bengaluru office in HSR Layout.',
      'Someone asked me the same thing earlier, and the job post does not say.', 'Main abhi call nahi kar sakti, lekin calling hours mein call karungi.'];
    expect(HONEST.length).toBeGreaterThanOrEqual(10);
    for (const t of HONEST) expect(filterReply(t, undefined, JD, warm), t).toBeNull();
    // With a teammate in the chat (M054 F7) the team line is allowed, as before.
    expect(filterReply('Someone from our side will reach out.', undefined, JD, { ...warm, team: true })).toBeNull();
  });
});

// ── minors ───────────────────────────────────────────────────────────────────────────────────────

describe('minors', () => {
  it('1: the call-now promises the filter missed', () => {
    for (const t of ["I'll give you a call right now.", 'Calling you right away!', 'Abhi main call karti hoon.', 'Thoda wait karo, call aa raha hai.',
      'अभी मैं कॉल करती हूँ।']) {
      expect(filterReply(t, undefined, '', warm), t).toBe('filter_call_promise');
    }
    expect(filterReply("I'm not calling you right now, but I'll call you within calling hours.", undefined, '', warm)).toBeNull();
  });

  it('2: "I am driving now, will call back" is no request for the call now', () => {
    expect(mentionsCallNow('I am driving now, will call back')).toBe(false);
    expect(mentionsCallNow("I'm free right now, please go ahead with the call")).toBe(true);
    expect(mentionsCallNow('Yes please, call me now. I\'m free.')).toBe(true);
  });

  it('3: the limit line never says "until tomorrow" (the cycle limit does not reset tomorrow)', () => {
    for (const t of [REPLY_CHAT_LIMIT, REPLY_CHAT_LIMIT_HINGLISH, REPLY_CHAT_LIMIT_HINDI]) {
      expect(t).not.toMatch(/tomorrow|kal tak|कल तक/i);
    }
  });

  it('4: no call promise in the limit line after a message that may ask for no calls', async () => {
    for (const words of ['Pls dnt call me', 'please stop calling me', 'mujhe call mat karo', 'not interested']) {
      expect(mayAskForNoCalls(words), words).toBe(true);
      const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({ limit: true }, words)] }) });
      await runChatTick({ store, dailyTurns: 300, propose: vi.fn() });
      const [[, text]] = settled(store) as [string, string][];
      expect(text, words).not.toContain(REPLY_CHAT_LIMIT_CALL);
      expect(text, words).not.toMatch(/call you|call karungi/i);
    }
    expect(mayAskForNoCalls('What is the shift?')).toBe(false);
    // A plain question still gets the call line where a call is planned.
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({ limit: true }, 'What is the shift?')] }) });
    await runChatTick({ store, dailyTurns: 300, propose: vi.fn() });
    expect((settled(store)[0] as string[])[1]).toBe(chatLimitText('en', 'promise'));
  });

  it('5: a shift time is not dropped because the sentence mentions the call; a call at that time still is', () => {
    expect(filterReply("The shift is 11 AM to 8 PM, and I'll call you within calling hours.", undefined, JD, warm)).toBeNull();
    expect(filterReply('शिफ्ट 11 AM से 8 PM तक है, और मैं आपको कॉल करूँगी।', undefined, JD, warm)).toBeNull();
    for (const t of ["I'll call you after 11 AM tomorrow.", "I'll call you tomorrow, after 11 AM.", "I'll call you at 11 AM, when your shift starts.",
      'Main aapko 11 baje call karungi.', 'Expect my call around 8 PM.']) {
      expect(filterReply(t, undefined, JD, warm), t).toBe('filter_time');
    }
  });

  it('6: "hand-off" in the job description is no leak; her own hand-off still is refused', () => {
    expect(filterReply('The role has a hand-off between day and night teams.', undefined, JD, warm)).toBeNull();
    expect(filterReply('Handoff.', undefined, JD, warm)).toBe('filter_leak');
    expect(filterReply('Uske liye hand off kar rahi hoon.', undefined, JD, warm)).toBe('filter_offer');
    expect(filterReply("I'll hand off your question.", undefined, JD, warm)).toBe('filter_offer');
  });

  it('7: Lexy\'s no-detail exemption covers only its own clause', () => {
    expect(filterLexyReply("I don't have details on that, but you will move to the next round.")).toBe('filter_promise');
    expect(filterLexyReply("I don't have any detail on how soon results come.")).toBeNull();
  });

  it('8: every word dropped after a non-question: a short acknowledgement, never the no-detail line', async () => {
    const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'Please try after 6:30 hi')] }) });
    await runChatTick({ store, dailyTurns: 300, chatDeps: { runner: runner({ action: 'reply', reply: "Sure, I'll call you after 6:30 PM." }) } });
    expect(settled(store)).toEqual([['reply', REPLY_ALREADY_YES, 'handoff']]);
    // No call planned (a closed cold thread), or the message may ask for no calls: the plain one.
    const closed = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({ lane: 'cold', state: 'no' }, 'Please try after 6:30 hi')] }) });
    await runChatTick({ store: closed, dailyTurns: 300, propose: async () => ({ kind: 'handoff', code: 'filter_time' }) });
    expect(settled(closed)).toEqual([['reply', REPLY_ALREADY_NO, 'handoff']]);
    // A question still gets the no-detail line.
    const asked = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item({}, 'Can you call after 6:30?')] }) });
    await runChatTick({ store: asked, dailyTurns: 300, propose: async () => ({ kind: 'handoff', code: 'filter_time' }) });
    expect((settled(asked)[0] as unknown[])[0]).toBe('handoff');
  });
});

// ── a 21-turn chat: the limit line once, then silence ────────────────────────────────────────────

describe('a 21-turn chat against a store that keeps 0235\'s rules', () => {
  it('20 answers, the limit line once at the 21st, nothing after it that day', async () => {
    // The fake keeps 0235's claim contract: turns 1 to 20 are model turns; the 21st typed message is handed over
    // once as the `limit` item; later typed messages that day are `quiet` (never claimed).
    let turns = 0;
    let limited = false;
    const chat: ClaimedChat['chat'] = [{ from: 'christy', kind: 'template', code: 'warm' }];
    let pending: string | null = null;
    const store = fakeStore({
      chatClaim: async () => {
        if (pending === null) return { status: 'ok', items: [] };
        const words = pending;
        pending = null;
        if (turns >= 20) {
          if (limited) return { status: 'ok', items: [] };
          limited = true;
          return { status: 'ok', items: [item({ limit: true, chat: [...chat, { from: 'candidate', kind: 'text', text: words }] })] };
        }
        turns += 1;
        return { status: 'ok', items: [item({ chat: [...chat, { from: 'candidate', kind: 'text', text: words }] })] };
      },
      chatSettle: async (_t: string, _c: string, _k: string, text: string | null) => {
        if (text !== null) chat.push({ from: 'christy', kind: 'reply', text });
        return { status: 'ok', sent: 'chat' };
      },
    });
    const propose = vi.fn(async () => ({ kind: 'reply' as const, text: 'The shift is 11 AM to 8 PM.' }));
    const sentPerMessage: number[] = [];
    for (let i = 1; i <= 23; i += 1) {
      pending = `Question number ${i}?`;
      const before = settled(store).length;
      await runChatTick({ store, dailyTurns: 300, propose });
      sentPerMessage.push(settled(store).length - before);
    }
    expect(propose).toHaveBeenCalledTimes(20);
    const texts = settled(store).map((s) => s[1] as string);
    expect(texts).toHaveLength(21);
    expect(texts.filter((t) => t.startsWith(REPLY_CHAT_LIMIT))).toHaveLength(1);
    expect(texts[20]).toBe(`${REPLY_CHAT_LIMIT} ${REPLY_CHAT_LIMIT_CALL}`);
    expect(sentPerMessage.slice(20)).toEqual([1, 0, 0]);
  });
});
