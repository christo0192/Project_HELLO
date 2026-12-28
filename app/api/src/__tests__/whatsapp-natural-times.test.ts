/**
 * M066 release B, "Everyday times": what the API adds to a message, the words of every new code, the model's line.
 * The reader itself: whatsapp-natural-time.test.ts. What the database does with it: whatsapp_natural_times_assert.sql.
 * Invented data only.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { proposeChatReply, type ChatInput } from '../integrations/whatsapp/chat.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import { isSoftNo } from '../integrations/whatsapp/natural-read.js';
import { renderReply } from '../integrations/whatsapp/render.js';
import { withNaturalTurns } from '../integrations/whatsapp/natural-turns.js';
import type { ClaimedChat, WhatsappStore } from '../integrations/whatsapp/store.js';
import * as texts from '../integrations/whatsapp/texts-times.js';
import { APPROVED_OLDER, APPROVED_TIMES, APPROVED_WHICH_ROLE } from './fixtures/whatsapp-times-approved.js';
import * as n90 from './fixtures/whatsapp-times-n90.js';
import { metaInboundBody } from './support/fake-meta-whatsapp.js';

const PHONE_ID = '1234500077';
const NOW = '2026-12-26T09:30:00.000Z'; // Sat 26 Dec, 15:00 IST
const say = (text: string, natural = true) => {
  const body = metaInboundBody(PHONE_ID, '919999208001', { id: 'wamid.in.times.1', type: 'text', text: { body: text }, timestamp: '1798277400' } as never);
  return parseWebhook(body, PHONE_ID, { nowIso: NOW, excludePhoneParsing: false }, natural).messages[0]!;
};

describe('N16, N17: what an inbound message carries', () => {
  it('a wish about when, only with natural chat armed', () => {
    expect(say('i am free after 6').nat?.when).toMatchObject({ k: 'win', from: '202612261800' });
    expect(say('i am free after 6', false).nat).toBeUndefined();
  });

  it('nothing where another reader already took the message', () => {
    for (const t of ['yes', 'no', 'ok', 'call me at 6 pm', 'call me now', 'stop', 'not interested', 'hello']) {
      expect(say(t).nat?.when, t).toBeUndefined();
      expect(say(t).nat?.soft, t).toBeUndefined();
    }
  });

  it('"do not call before a time" stays a STOP phrase and carries the time; the database decides', () => {
    const m = say("don't call before 5:30");
    expect(m.class).toBe('stop_maybe');
    expect(m.nat?.when).toMatchObject({ k: 'win', from: '202612261730' });
    expect(say("don't call me").nat?.when).toBeUndefined();
  });

  it('"do not call me for the next 3 days" ends: a time beside the STOP phrase, as the database takes it', () => {
    for (const t of ["please don't call me for the next three days", 'dont call for 3 days', 'agle 2-3 din call mat karna']) {
      const m = say(t);
      expect(m.class, t).toBe('stop_maybe');
      expect(m.nat?.when, t).toEqual({ k: 'win', from: '202612290915', to: '202612292100' });
    }
    expect(say('not free for the next 3 days').nat?.when).toEqual({ k: 'win', from: '202612290900', to: '202612292100' });
    for (const t of ["don't call me for this job", 'stop calling me for 3 days', "don't call me, not interested, for 3 days"]) {
      expect(say(t).class, t).toBe('stop_maybe');
      expect(say(t).nat?.when, t).toBeUndefined();
    }
    for (const t of ['stop', "don't call me again", "don't call me"]) expect([say(t).class, say(t).nat?.when], t).toEqual(['stop', undefined]);
  });

  it('T5: only a whole message that puts the decision off is soft', () => {
    for (const t of ['dekhte hain', 'Will let you know.', 'let me think', 'baad me bata dungi', 'I will try',
      // N90
      'maybe later', 'Not sure yet', 'let me discuss with my family', 'thinking about it', 'family se baat karke bataunga', 'abhi sure nahi hu']) {
      expect(isSoftNo(t), t).toBe(true);
      expect(say(t).nat?.soft, t).toBe(true);
    }
    for (const t of ['will you let me know the salary?', 'let me know the location', 'i will let you know after i talk to my family about the shift', 'no', 'not interested', 'try calling now', 'maybe', 'later', 'not sure what the role is', 'thinking about it, what is the salary', '']) {
      expect(isSoftNo(t), t).toBe(false);
    }
    for (const t of [...n90.N90_SOFT, ...n90.N90_MORE_SOFT]) expect([t, isSoftNo(t)]).toEqual([t, true]);
    for (const t of [...n90.N90_NOT_SOFT, ...n90.N90_MORE_NOT_SOFT]) expect([t, isSoftNo(t)]).toEqual([t, false]);
  });
});

describe('N18, N22: the words and buttons of each code', () => {
  const buttons = (code: string) => {
    const r = renderReply(code, null);
    if (r?.kind !== 'buttons') throw new Error(`${code} is no button message`);
    return { body: r.body, buttons: r.buttons };
  };

  it('up to three times; each button names day and time and books that slot', () => {
    expect(buttons('bkopt_20261226_01800_01930_02030')).toEqual({
      body: "Which time suits you? Tap one and I'll call you then.",
      buttons: [
        { label: 'Sat 26 Dec, 6 PM', choice: 'at', slot: '202612261800' },
        { label: 'Sat 26 Dec, 7:30 PM', choice: 'at', slot: '202612261930' },
        { label: 'Sat 26 Dec, 8:30 PM', choice: 'at', slot: '202612262030' },
      ],
    });
    expect(buttons('bkopt_20261231_10900').buttons).toEqual([{ label: 'Fri 1 Jan, 9 AM', choice: 'at', slot: '202701010900' }]);
  });

  it('N16: the hold is named with its day; a booked call keeps its time until they tap', () => {
    expect(buttons('bkopth_01800_20261226_01800_02030').body).toBe('Okay, not before 6 PM today. Which time suits you?');
    expect(buttons('bkopth_11100_20261226_11100_12030').body).toBe('Okay, not before 11 AM tomorrow. Which time suits you?');
    expect(buttons('bkopth_21430_20261226_21430').body).toBe('Okay, not before 2:30 PM on Mon 28 Dec. Which time suits you?');
    expect(buttons('bkoptm_01700_20261226_01800').body).toBe('Your call is booked for Sat 26 Dec at 5 PM. To move it, tap a new time.');
  });

  it('N90: the same in Hinglish, for a chat in Hinglish; English stays the default', () => {
    const body = (code: string): string | undefined => texts.readTimesCode(code, 'hinglish')?.body;
    expect(body('bkopt_20261226_01800')).toBe('Kaunsa time aapko theek rahega? Ek time tap kijiye, main tab call karungi.');
    expect(body('bkopth_01800_20261226_01800_02030')).toBe('Theek hai, aaj 6 PM se pehle nahi. Kaunsa time aapko theek rahega?');
    expect(body('bkopth_11100_20261226_11100')).toBe('Theek hai, kal 11 AM se pehle nahi. Kaunsa time aapko theek rahega?');
    expect(body('bkopth_21430_20261226_21430')).toBe('Theek hai, Mon 28 Dec 2:30 PM se pehle nahi. Kaunsa time aapko theek rahega?');
    expect(body('bkoptm_01700_20261226_01800')).toBe('Aapki call Sat 26 Dec ko 5 PM par booked hai. Time badalna ho to naya time tap kijiye.');
    expect(texts.readTimesCode('bkopt_20261226_01800', 'hinglish')?.slots).toEqual(texts.readTimesCode('bkopt_20261226_01800')?.slots);
  });

  it('T5: the soft no', () => {
    expect(buttons('nat_soft')).toEqual({ body: texts.TIMES_SOFT, buttons: [{ label: 'Other times', choice: 'times' }, { label: 'Not interested', choice: 'no' }] });
    expect(buttons('nat_soft_cold').body).toBe(texts.TIMES_SOFT_COLD);
    expect(buttons('nat_soft_cold').buttons.map((b) => b.label)).toEqual(['Yes, call me', 'Not interested']);
  });

  it('N90: a row in Hinglish has the Hinglish words and the same buttons; any other row is English', () => {
    for (const [code, hinglish] of [
      ['bkopt_20271104_01800_01830', texts.TIMES_OFFER_HINGLISH],
      ['bkopth_01800_20271104_01800_01830', texts.TIMES_OFFER_HOLD_HINGLISH.replace('{when}', 'aaj 6 PM')],
      ['nat_soft', texts.TIMES_SOFT_HINGLISH], ['nat_soft_cold', texts.TIMES_SOFT_COLD_HINGLISH],
    ] as const) {
      const hi = renderReply(code, null, null, { voice: 'hi' });
      expect(hi, code).toEqual({ ...buttons(code), kind: 'buttons', body: hinglish });
      for (const voice of ['en', null, 'xx']) expect(renderReply(code, null, null, { voice }), code).toEqual({ kind: 'buttons', ...buttons(code) });
    }
  });

  it('a damaged code sends nothing', () => {
    for (const c of ['bkopt_', 'bkopt_20261226', 'bkopt_20261226_01810', 'bkopt_20260230_01800', 'bkopt_20261226_02560',
      'bkopt_20261226_01800_01900_02000_02030', 'bkopth_20261226_01800', 'bkoptx_01800_20261226_01800']) {
      expect(renderReply(c, null), c).toBeNull();
    }
  });

  it('every label fits a WhatsApp button (20 characters), on every day and quarter hour', () => {
    for (let day = 0; day < 370; day += 1) {
      const d = new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10).replace(/-/g, '');
      for (const t of ['1015', '1045', '1230', '2045']) expect(texts.timeButtonLabel(`${d}${t}`).length, `${d}${t}`).toBeLessThanOrEqual(20);
    }
  });

  it('plain texts: no dash, no curly quote, no emoji; each one marked confirmed', () => {
    const src = readFileSync(resolve(__dirname, '../integrations/whatsapp/texts-times.ts'), 'utf8');
    for (const t of texts.TIMES_CANDIDATE_TEXTS) expect(t).toMatch(/^[ -~]+$/);
    for (const t of texts.TIMES_CANDIDATE_TEXTS) expect(t).not.toMatch(/ - |--/);
    expect(src.match(/^\/\*\* confirmed 2026-12-27 \(T/gm)).toHaveLength(texts.TIMES_CANDIDATE_TEXTS.length);
  });
});

describe('N105: every fixed text 0261 can send is the approved wording, letter by letter', () => {
  const body = (code: string, voice: 'en' | 'hi') => renderReply(code, null, null, { voice })?.body;
  const sql = readFileSync(resolve(__dirname, '../../../supabase/migrations/0261_whatsapp_natural_times.sql'), 'utf8').replace(/--.*$/gm, '');

  it.each(Object.entries(APPROVED_TIMES))('%s in English and Hinglish', (_id, t) => {
    expect(body(t.code, 'en')).toBe(t.en);
    expect(body(t.code, 'hi')).toBe(t.hi);
  });

  it.each(APPROVED_OLDER)('%s: %s', (_id, code, text) => expect(body(code, 'en')).toBe(text));

  it('covers every text code named in 0261', () => {
    const known = new Set([...Object.values(APPROVED_TIMES).map((t) => t.code), ...APPROVED_OLDER.map((r) => r[1])].map((c) => c.replace(/_\d.*$/, '')));
    // results and marks of a turn, no words; nat_role carries the question the database writes (next test)
    const noText = new Set(['nat_quiet', 'nat_chat', 'nat_role', 'nat_role_act', 'nat_media_again', 'tap_notice', 'tap_off', 'tap_stamped', 'tap_in_call', 'tap_again']);
    // a prefix ('bkopth_' || ...) counts as its code; 'nat_' alone is put before voice, file or other
    const named = [...sql.matchAll(/'((?:nat_|tap_|yes_|bk)[a-z_]*)/g)].map((m) => m[1]!.replace(/_+$/, '')).filter((c) => c !== 'nat' && !noText.has(c));
    expect(named.length).toBeGreaterThan(20);
    expect([...new Set(named)].filter((c) => !known.has(c))).toEqual([]);
    for (const c of noText) if (c !== 'nat_role') expect(renderReply(c, null, null, { voice: 'en' }), c).toBeNull();
  });

  it('H49: the question the database writes', () => {
    const m0260 = readFileSync(resolve(__dirname, '../../../supabase/migrations/0260_whatsapp_natural_chat.sql'), 'utf8');
    expect(m0260).toContain(`'${APPROVED_WHICH_ROLE}'`);
    expect(sql).not.toContain('Which one is this about?');
  });
});

describe('N16: the one line the model gets about the hold', () => {
  it('names the time and day, and never promises a call where none may be promised', () => {
    expect(texts.timesHoldStatus('202612261800', true)).toContain('not to be called before 6 PM on Sat 26 Dec');
    expect(texts.timesHoldStatus('202612261800', true)).toContain('You will call after that');
    expect(texts.timesHoldStatus('202612261800', false)).toContain('Never say or hint that you will call');
    expect(texts.timesHoldStatus('202612261800', false)).not.toContain('You will call after that');
  });
});

describe('N16, N17: a time inside a longer talk (the chat worker)', () => {
  const tick = async (said: readonly string[], over: Record<string, unknown> = {}, answer: Record<string, unknown> = { status: 'ok', sent: 'when_offer' }, proposal: unknown = { kind: 'book' }) => {
    const calls: unknown[] = [];
    const asked: ChatInput[] = [];
    const item = {
      thread_id: '11111111-1111-4111-8111-111111111111', claimed_at: NOW, lane: 'warm', state: 'waiting', job_title: 'Inside Sales', job_description: 'x',
      deferrals_left: 2, natural: true, times: true, mid_sha: null,
      chat: [{ from: 'christy', kind: 'reply', code: 'chat', body: 'It is a full-time role.' }, ...said.map((text) => ({ from: 'candidate', kind: 'text', text }))], ...over,
    } as unknown as ClaimedChat;
    const r = await runChatTick({
      store: {
        chatClaim: async () => ({ status: 'ok', items: [item] }),
        chatSettle: async (_t: string, _c: string, kind: string) => { calls.push(['chat', kind]); return { status: 'ok', sent: kind }; },
        chatSettleBook: async (_t: string, _c: string, kind: string, arg: string | null) => { calls.push(['book', kind, arg]); return { status: 'ok', action: 'list' }; },
        chatSettleAgain: async (_t: string, _c: string, _x: boolean, _n: string, _team?: boolean, when?: unknown) => { calls.push(['again', when]); return answer; },
      } as unknown as WhatsappStore,
      dailyTurns: 300, tapEnabled: true, bookEnabled: true, clock: () => new Date(NOW),
      propose: async (input: ChatInput) => { asked.push(input); return proposal as never; },
    });
    return { calls, asked, outcomes: r.outcomes };
  };

  it('no exact time: the everyday one goes to the database, the newest counts', async () => {
    const r = await tick(['i am free after 4', 'actually call me after 6']);
    expect(r.calls).toEqual([['again', expect.objectContaining({ k: 'win', from: '202612261800' })]]);
    expect(r.outcomes).toEqual({ times_when_offer: 1 });
  });

  it('an exact time is booked as before, and with everyday times off nothing changes', async () => {
    expect((await tick(['call me tomorrow at 5 pm'])).calls).toEqual([['book', 'at', '202612271700']]);
    for (const over of [{ times: false }, { times: undefined }]) {
      expect((await tick(['call me after 6'], over)).calls).toEqual([['book', 'none', null]]);
    }
  });

  it('a lone number, a refusal of calls and a talk without a time: the list, as before', async () => {
    for (const t of ['6', "don't call after 6", "don't call before 6", 'when can we talk?']) expect((await tick([t])).calls, t).toEqual([['book', 'none', null]]);
  });

  it('superseded ends the turn; a database that cannot answer gets the call of before', async () => {
    expect(await tick(['after 6'], {}, { status: 'superseded' })).toMatchObject({ calls: [['again', { k: 'win' }]], outcomes: { superseded: 1 } });
    expect((await tick(['after 6'], {}, { status: 'invalid' })).calls.map((c) => (c as unknown[])[0])).toEqual(['again', 'book']);
  });

  it('the wish travels in the settle call only when there is one', async () => {
    const sent: unknown[] = [];
    const store = withNaturalTurns({
      naturalClaim: async () => ({ status: 'ok', items: [] }),
      naturalSettle: async (_t: string, _c: string, fn: string, args: unknown) => { sent.push([fn, args]); return { status: 'ok' }; },
    } as unknown as WhatsappStore, () => undefined);
    await store.chatSettleAgain!('t', 'c', false, NOW, true);
    await store.chatSettleAgain!('t', 'c', false, NOW, false, { k: 'ask' });
    expect(sent).toEqual([['again', { xpp: false, team: true }], ['again', { xpp: false, when: { k: 'ask' } }]]);
  });

  it('the model gets the hold as its call status, and nothing about it without one', async () => {
    expect((await tick(['what is the pay?'], { not_before: '202612261800' }, {}, { kind: 'reply', text: 'I do not have that detail.' })).asked[0]!.natural)
      .toEqual({ timeOpen: false, notBefore: '202612261800' });
    expect((await tick(['what is the pay?'], { not_before: null }, {}, { kind: 'reply', text: 'I do not have that detail.' })).asked[0]!.natural).toEqual({ timeOpen: false });
    const prompt = async (natural: ChatInput['natural']) => {
      const seen: string[] = [];
      await proposeChatReply({
        job: { title: 'Inside Sales', description: 'Full-time role in Pune.' }, lane: 'warm', state: 'waiting', allowed: ['stop'], hours: { open: '09:00', close: '21:00' },
        chat: [{ from: 'candidate', text: 'where is the office?' }], ...(natural ? { natural } : {}),
      }, { runner: { runDeepseek: async (...a: unknown[]) => { seen.push(JSON.stringify(a)); return JSON.stringify({ action: 'reply', reply: 'In Pune.', topic: '' }); } } } as never);
      return seen.join();
    };
    expect(await prompt({ timeOpen: false, notBefore: '202612261800' })).toContain('not to be called before 6 PM on Sat 26 Dec');
    for (const n of [undefined, { timeOpen: false }, { timeOpen: false, notBefore: 'soon' }]) expect(await prompt(n)).not.toContain('not to be called before');
  });
});
