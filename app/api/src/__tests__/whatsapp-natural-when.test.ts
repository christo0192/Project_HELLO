/**
 * T1, T2 (order of 27 December): a chat turn that names or changes the time of the call, or asks when it can be, brings
 * the question for that time or the list; her own words never stand in its place. Only with everyday times on.
 */
import { describe, expect, it } from 'vitest';
import { slotInstant } from '../integrations/whatsapp/book-time.js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { callTimeAsked } from '../integrations/whatsapp/natural-when.js';
import type { ClaimedChat, WhatsappStore } from '../integrations/whatsapp/store.js';
import { REPLY_AI_DISCLOSURE } from '../integrations/whatsapp/texts.js';
import { ASKED_60, CANCELS, FRESH_ASKED, FRESH_NOT_ASKED, HARDER, LATER_ASKED, LATER_NOT_ASKED, NOT_ASKED_40, NOT_THIS_CALL, HER_CALL_COMES, NOT_BEHIND_THE_JOB, RULED_OUT, TO_THEM, TWO_TIMES, THIRD_ASKED, THIRD_NOT_ASKED, TURNED, type Asked } from './fixtures/whatsapp-times-asked.js';

const NOW = '2026-12-28T06:30:00.000Z';
const day = (ms: number): number => Math.floor((ms + 330 * 60_000) / 86_400_000);
const FIRST = 'I would like to call you about the role. Tap Call me now, Call me tomorrow or Don\'t call me.';
const JOB = 'The shift is 12 PM to 9 PM, Monday to Friday, in the Pune office.';

function got([said, want, about]: Asked): string {
  const r = callTimeAsked(typeof said === 'string' ? [said] : said, about === 'job' ? JOB : FIRST, NOW);
  if (r === null) return '-';
  if (r.when === null) return 'list';
  if (r.when.k === 'win' && want.startsWith('after')) {
    const d = day(slotInstant(r.when.from)!.getTime()) - day(Date.parse(NOW));
    return `after ${d === 0 ? '' : `d${d} `}${r.when.from.slice(8, 10)}:${r.when.from.slice(10)}`;
  }
  if (r.when.k !== 'at') return 'times';
  return `at d${day(slotInstant(r.when.slot)!.getTime()) - day(Date.parse(NOW))} ${r.when.slot.slice(8, 10)}:${r.when.slot.slice(10)}`;
}
const name = ([said, want, about]: Asked): readonly [string, string, Asked] => [typeof said === 'string' ? said : said.join(' / '), want, [said, want, about] as Asked];

describe('T1, T2: they name or change the time of the call, or ask when it can be', () => {
  it('at least 60 sentences, each once', () => {
    expect(new Set(ASKED_60.map(([s]) => String(s))).size).toBe(ASKED_60.length);
    expect(ASKED_60.length).toBeGreaterThanOrEqual(60);
    expect(NOT_ASKED_40.length).toBeGreaterThanOrEqual(40);
  });
  it.each(ASKED_60.map(name))('%s: %s', (_t, want, row) => expect(got(row)).toBe(want));
  it.each([...FRESH_ASKED, ...THIRD_ASKED].map(name))('fresh: %s: %s', (_t, want, row) => expect(got(row)).toBe(want));
});

describe('a time that is not one for the call: her words go, as before', () => {
  it.each(NOT_ASKED_40.map(name))('%s', (_t, want, row) => expect(got(row)).toBe(want));
  it.each([...FRESH_NOT_ASKED, ...THIRD_NOT_ASKED].map(name))('fresh: %s', (_t, want, row) => expect(got(row)).toBe(want));
});

describe('a call taken back', () => {
  it.each(CANCELS.map(name))('%s: %s', (_t, want, row) => expect(got(row)).toBe(want));
  it('ends like any other cancel: her words, or the booking message when the model says so; never a time question', async () => {
    for (const [said] of CANCELS.filter(([, want]) => want === '-')) {
      for (const c of ['bkok_202612281700', 'bkhave_202612281700', TODAY_LIST]) {
        expect(await turn([String(said)], reply('Ok.'), { before: [her(c)] }), String(said)).toEqual([['words', 'reply', 'Ok.', null]]);
        expect(await turn([String(said)], { kind: 'book' }, { before: [her(c)] }), String(said)).toEqual([['book', 'none', null]]);
      }
    }
  });
});

describe('review D3-7', () => {
  it.each(LATER_ASKED.map(name))('%s', (_t, _want, row) => expect(got(row)).not.toBe('-'));
  it.each([...NOT_THIS_CALL, ...LATER_NOT_ASKED].map(name))('not this call: %s', (_t, want, row) => expect(got(row)).toBe(want));
  it.each(TURNED.map(name))('%s: %s', (_t, want, row) => expect(got(row)).toBe(want));
});

describe('harder ones, both ways', () => {
  it.each(HARDER.map(name))('%s: %s', (_t, want, row) => expect(got(row)).toBe(want));
});

// ── The chat worker ────────────────────────────────────────────────────────────────────────────────────────────────

type Row = { from: string; kind: string; code?: string; text?: string };
const her = (code: string): Row => ({ from: 'christy', kind: 'reply', code });
const herWords = (text: string): Row => ({ from: 'christy', kind: 'text', text });
const TODAY_LIST = 'bklist_20261228_00007fe0';

async function turn(said: readonly string[], proposal: unknown, over: { before?: readonly Row[]; item?: Record<string, unknown>; book?: boolean } = {}) {
  const calls: unknown[] = [];
  const item = {
    thread_id: '11111111-1111-4111-8111-111111111111', claimed_at: NOW, lane: 'warm', state: 'waiting', job_title: 'Inside Sales', job_description: 'x',
    deferrals_left: 2, natural: true, times: true, mid_sha: null,
    chat: [...(over.before ?? [{ from: 'christy', kind: 'template', code: 'warm', variant: 'tap' }]), ...said.map((text) => ({ from: 'candidate', kind: 'text', text }))], ...over.item,
  } as unknown as ClaimedChat;
  await runChatTick({
    store: {
      chatClaim: async () => ({ status: 'ok', items: [item] }),
      bookStatus: async () => ({ status: 'ok', offerable: over.book !== false, booked: false }),
      chatSettle: async (_t: string, _c: string, kind: string, text: string | null, action: string | null) => { calls.push(['words', kind, text, action]); return { status: 'ok', sent: kind }; },
      chatSettleBook: async (_t: string, _c: string, kind: string, arg: string | null) => { calls.push(['book', kind, arg]); return { status: 'ok', action: 'list' }; },
      chatSettleAgain: async (_t: string, _c: string, _x: boolean, _n: string, team?: boolean, when?: unknown) => { calls.push(['again', when, team === true]); return { status: 'ok', sent: 'x' }; },
      settleLed: async (_t: string, _c: string, fn: string, args: Record<string, unknown>, lead: string) => { calls.push(['led', fn, args.when ?? args.kind, args.team === true, lead]); return { status: 'ok', sent: 'x', action: 'x' }; },
    } as unknown as WhatsappStore,
    dailyTurns: 300, tapEnabled: true, bookEnabled: true, clock: () => new Date(NOW), propose: async () => proposal as never,
  });
  return calls;
}
const at = (slot: string) => ({ k: 'at', slot });
const reply = (text: string) => ({ kind: 'reply', text });
const LIST = [['book', 'none', null]];

describe('T1, T2: the turns of the real chats', () => {
  it('T1: "tomorrow at 5 in the evening" is asked back, whatever she wrote', async () => {
    const said = ["Hi Christy, thanks for reaching out! Now isn't a good time for me actually. Can we do tomorrow at 5 in the evening?"];
    for (const p of [reply('I call between 9 AM and 9 PM IST. Tap *Call me tomorrow* and I will call you then.'), { kind: 'handoff' }, { kind: 'fallback', code: 'x' }, { kind: 'book' }]) {
      expect(await turn(said, p), JSON.stringify(p)).toEqual([['again', at('202612291700'), false]]);
    }
  });
  it('T1: after the list, "can we do 7 instead?"', async () => {
    expect(await turn(['Actually sorry, I have a dentist visit around that time. Can we do 7 instead?'], reply('7 works as a window.'), { before: [her(TODAY_LIST)] }))
      .toEqual([['again', at('202612281900'), false]]);
    expect(await turn(['7 is outside the times you listed yaar, but window chalega. Just to confirm - 7 PM today is locked, right?'], reply('I cannot say exactly when.'), { before: [her(TODAY_LIST), herWords('7 works as a window.')] }))
      .toEqual([['again', at('202612281900'), false]]);
  });
  it('T2: "toh call kab kar sakte ho?" brings the list', async () => {
    const said = ['Oh ok, office role hai to thik hai. 12 se 9 PM shift chalega. Toh call kab kar sakte ho?'];
    expect(await turn(said, { kind: 'handoff', text: 'Mere paas abhi yeh detail nahi hai.' }, { before: [herWords(JOB)] })).toEqual(LIST);
  });
  it('every sentence of the tables: the question or the list, and the other table: her words', async () => {
    for (const [said, , about] of [...ASKED_60, ...FRESH_ASKED, ...THIRD_ASKED]) {
      const calls = await turn(typeof said === 'string' ? [said] : said, reply('My own words.'), about === 'job' ? { before: [herWords(JOB)] } : {});
      expect(calls.map((c) => (c as unknown[])[0]), String(said)).not.toContain('words');
      expect(calls, String(said)).toHaveLength(1);
    }
    for (const [said, , about] of [...NOT_ASKED_40, ...FRESH_NOT_ASKED, ...THIRD_NOT_ASKED, ...NOT_THIS_CALL, ...LATER_NOT_ASKED]) {
      expect(await turn([String(said)], reply('My own words.'), about === 'job' ? { before: [herWords(JOB)] } : {}), String(said)).toEqual([['words', 'reply', 'My own words.', null]]);
    }
  });
});

describe('what comes before a time', () => {
  const said = ['Can we do 7 instead?'];
  const words = [['words', 'reply', 'Ok.', null]];
  it('STOP, not interested and refused calls', async () => {
    expect(await turn(said, { kind: 'confirm', action: 'stop' })).toEqual([['words', 'confirm', null, 'stop']]);
    expect(await turn(said, { kind: 'confirm', action: 'no' })).toEqual([['words', 'confirm', null, 'no']]);
    for (const t of ['stop', "Please don't call me at 5", 'mujhe 5 baje call mat karna', 'no more calls please, not at 7', 'मुझे 5 बजे कॉल मत करना']) {
      expect(await turn([t, ...said], reply('Ok.')), t).toEqual(words);
      expect(await turn([...said, t], reply('Ok.')), t).toEqual(words);
    }
  });
  it('an open question of ours that is not about a time, and a call on its way', async () => {
    for (const c of ['confirm_no', 'confirm_stop', 'nat_role', 'tap_calling', 'tap_soon']) expect(await turn(said, reply('Ok.'), { before: [her(c)] }), c).toEqual(words);
    for (const c of ['nat_now', 'confirm_tomorrow', 'tap_missed', 'bkask_202612281700']) expect(await turn(said, reply('Ok.'), { before: [her(c)] }), c).toEqual([['again', at('202612281900'), false]]);
  });
  it('"call me now" keeps its button; a time in the same turn wins only when it can be read', async () => {
    expect((await turn(['kab call karoge? abhi kar sakte ho?'], { kind: 'offer_now' })).map((c) => (c as unknown[])[0])).toEqual(['words']);
    expect(await turn(["not now, can we do 7?"], { kind: 'offer_now' })).toEqual([['again', at('202612281900'), false]]);
  });
  it('"shall I call you tomorrow?" stays the question for a day without a time', async () => {
    expect(await turn(['Can we talk tomorrow?'], { kind: 'confirm', action: 'tomorrow' })).toEqual([['words', 'confirm', null, 'tomorrow']]);
    expect(await turn(['Can we talk tomorrow at 5?'], { kind: 'confirm', action: 'tomorrow' })).toEqual([['again', at('202612291700'), false]]);
  });
  it('N80: a call our team set, or a thread that cannot be booked: her words', async () => {
    expect(await turn(said, reply('Ok.'), { item: { team_call: true } })).toEqual(words);
    expect(await turn(said, reply('Ok.'), { book: false })).toEqual(words);
    expect(await turn(said, reply('Ok.'), { item: { call: 'ended' } })).toEqual(words);
  });
});

describe('D3-6: a time inside a sentence never brings a call forward', () => {
  const words = [['words', 'reply', 'Ok.', null]];
  it('before the day they asked to wait for: the list, and the hold is not touched', async () => {
    const item = { not_before: '202612310900' };
    for (const t of ['Can we do 4 pm today?', 'My uncle is here, can you call me tomorrow at 5?', 'It is noisy here, try me at 5 pm']) {
      for (const p of [reply('Ok.'), { kind: 'book' }]) expect(await turn([t], p, { item }), t).toEqual(LIST);
    }
    expect(await turn(['I got a call at 4 pm'], reply('Ok.'), { item })).toEqual(words);
    expect(await turn(['What is the pay? Can we do 4 pm today?'], { kind: 'handoff' }, { item })).toEqual([['again', { k: 'ask' }, true]]);
    // "7 instead?" behind our question for tomorrow at five is tomorrow at seven
    expect(await turn(['Dentist around then. Can we do 7 instead?'], reply('Ok.'), { item: { not_before: '202612291700' }, before: [her('bkask_202612291700')] })).toEqual([['again', at('202612291900'), false]]);
    // the list of today is out: her words, and still no hold
    expect(await turn(['Can we do 4 pm today?'], reply('Ok.'), { item, before: [her(TODAY_LIST)] })).toEqual(words);
    // from that day on, and a message that is nothing but a time: as before
    expect(await turn(['Can we do Thursday at 5 pm?'], reply('Ok.'), { item })).toEqual([['again', at('202612311700'), false]]);
    expect(await turn(['tomorrow at 5'], reply('Ok.'), { item })).toEqual([['again', at('202612291700'), false]]);
    expect(await turn(['Can we do 4 pm today?'], reply('Ok.'), { item: { not_before: '202612281500' } })).toEqual([['again', at('202612281600'), false]]);
  });
  it('after "yes, call me" only a clear wish for another time holds that call', async () => {
    for (const c of ['yes_soon', 'yes_in_hours', 'tap_out_of_hours', 'tap_tomorrow']) {
      for (const between of [[], [{ from: 'candidate', kind: 'text', text: 'What is the shift?' }, { from: 'christy', kind: 'text', code: 'chat', text: JOB }]]) {
        const before = [her(c), ...between];
        for (const t of ['great. I talk to my family tonight', 'Ok, evening is best for me usually', 'when will you call?']) expect(await turn([t], reply('Ok.'), { before }), `${c} ${t}`).toEqual(words);
        expect(await turn(['Can you call me at 7 instead?'], reply('Ok.'), { before }), c).toEqual([['again', at('202612281900'), false]]);
        expect(await turn(['Is 7 pm ok for the call?'], reply('Ok.'), { before }), c).toEqual([['again', at('202612281900'), false]]);
      }
    }
    // a time question of ours since then: as always
    expect(await turn(['evening is better'], reply('Ok.'), { before: [her('yes_soon'), her('bkask_202612281300')] })).not.toEqual(words);
  });
});

describe('review of 28 December: clear wishes a repair had lost', () => {
  /** What went out, in the words of the rows. */
  const went = (calls: unknown[]): string => {
    const [kind, a] = calls[0] as [string, never];
    if (kind !== 'again') return kind === 'book' ? 'list' : '-';
    const w = a as { k: string; slot?: string; from?: string; to?: string };
    const s = w.slot ?? w.from!;
    const time = `${s.slice(8, 10)}:${s.slice(10)}`;
    return w.k === 'at' ? `at d${Number(s.slice(6, 8)) - 28} ${time}` : w.to!.endsWith('2100') ? `after ${time}` : 'times';
  };
  it.each(TO_THEM.map(name))('a call to them, %s: %s', async (_t, want, row) => {
    expect(went(await turn([row[0] as string], reply('Ok.'))), row[0] as string).toBe(want);
  });
  it.each(HER_CALL_COMES.map(name))('"I will call you soon", then %s: %s', async (_t, want, row) => {
    for (const c of ['yes_soon', 'yes_in_hours']) expect(went(await turn([row[0] as string], reply('Ok.'), { before: [her(c)] })), c).toBe(want);
    // a press of theirs comes first, as before
    expect(went(await turn([row[0] as string], reply('Ok.'), { before: [her('tap_soon')] }))).toBe('-');
  });
  it.each(TWO_TIMES.map(name))('two times or a "not", %s: %s', async (_t, want, row) => {
    expect(went(await turn([row[0] as string], reply('Ok.'), { before: [her('bkask_202612291100')], item: { not_before: '202612291100' } }))).toBe(want);
  });
  it.each(NOT_BEHIND_THE_JOB.map((t) => [t]))('behind her answer about the shift: %s', async (t) => {
    const before = [her('bkok_202612291100'), { from: 'candidate', kind: 'text', text: 'what is the shift?' } as Row, herWords('The shift is 1 PM to 10 PM. Is that ok for you?')];
    expect(went(await turn([t], reply('Ok.'), { before, item: { not_before: '202612291100' } }))).toBe('-');
  });
  it('an earlier time on the day of the wait is taken after our own list or question, and with a clear wish; the day before never', async () => {
    const today = (h: string) => ({ item: { not_before: `20261228${h}` } });
    for (const t of ['Can we do 12:30?', '1 pm works for the call']) expect(await turn([t], reply('Ok.'), { before: [her(TODAY_LIST)], ...today('1330') }), t).not.toEqual([['words', 'reply', 'Ok.', null]]);
    expect(await turn(['Can we do 12:30?'], reply('Ok.'), { before: [her(TODAY_LIST)], ...today('1330') })).toEqual([['again', at('202612281230'), false]]);
    for (const t of ['Can we do 4 instead?', 'No, please call me at 4 pm']) expect(await turn([t], reply('Ok.'), { before: [her('bkask_202612281700')], ...today('1700') }), t).toEqual([['again', at('202612281600'), false]]);
    // they said "after 6" themselves
    const own = { before: [her('bkopth_1800_20261228_1800_1930')], ...today('1800') };
    expect(await turn(['Actually can you call me at 4?'], reply('Ok.'), own)).toEqual([['again', at('202612281600'), false]]);
    expect(await turn(['4 pm is good weather for a walk'], reply('Ok.'), own)).not.toEqual([['again', at('202612281600'), false]]);
    // another day: the wait stays
    expect(await turn(['Can we do 4 pm today?'], reply('Ok.'), { before: [her('bkask_202612291700')], item: { not_before: '202612291700' } })).toEqual(LIST);
  });
  it('the time she asks for herself is the time of the call; an answer about something else is none', async () => {
    const six = [['again', at('202612281800'), false]];
    for (const q of ['What time should I note?', 'Which time would you like?', 'Kal kitne baje?', 'What time do you want?']) {
      expect(await turn(['Can we do 6 pm?'], reply('Ok.'), { before: [herWords(q)] }), q).toEqual(six);
      expect(await turn(['6 pm'], { kind: 'book' }, { before: [herWords(q)] }), q).not.toEqual(LIST);
    }
    for (const q of ['What time does your current office close?', 'When do you wake up?', 'What are your current working hours?']) {
      expect(await turn(['6 pm'], reply('Ok.'), { before: [herWords(q)] }), q).toEqual([['words', 'reply', 'Ok.', null]]);
    }
  });
});

describe('a time they rule out goes, the other one counts', () => {
  const asked = [her('bkask_202612291100')];
  const words = [['words', 'reply', 'Ok.', null]];
  it.each(RULED_OUT.map(name))('%s: %s', async (_t, want, row) => {
    const said = [row[0] as string];
    const m = /^at d(\d) (\d\d):(\d\d)$/.exec(want);
    const to = m === null ? null : [['again', at(`202612${28 + Number(m[1])}${m[2]}${m[3]}`), false]];
    for (const p of want === '-' ? [reply('Ok.')] : [reply('Ok.'), { kind: 'book' }]) {
      expect(await turn(said, p, { before: asked })).toEqual(to ?? (want === 'list' ? LIST : words));
    }
  });
  it('never the time they ruled out, also when the list of today is out', async () => {
    expect(await turn(['11 nahi hoga'], reply('Ok.'), { before: [her(TODAY_LIST), ...asked] })).toEqual(LIST);
    expect(await turn(['11 nahi hoga'], reply('Ok.'), { before: [...asked, her(TODAY_LIST)] })).toEqual(words);
    // no question of ours: her words, as before
    expect(await turn(['5 baje nahi ho payega'], reply('Ok.'))).toEqual(words);
  });
  it('"same time" on another day is the hour that is asked or booked now', async () => {
    for (const c of ['bkask_202612291100', 'bkok_202612291100']) {
      expect(await turn(['thursday is better, same time'], reply('Ok.'), { before: [her(c)] }), c).toEqual([['again', at('202612311100'), false]]);
      for (const t of ['Can we shift it to Wednesday, same time?', 'Wednesday same time', 'parso same time pe']) expect(await turn([t], reply('Ok.'), { before: [her(c)] }), `${c} ${t}`).toEqual([['again', at('202612301100'), false]]);
    }
    expect(await turn(['Can we shift it to Thursday, same time?'], reply('Ok.'))).toEqual([['again', { k: 'win', from: '202612310900', to: '202612312100' }, false]]);
  });
});

describe('D3-7: the answer to a question of hers about something else', () => {
  const asks = (text: string) => ({ before: [herWords(text)] });
  it('is no call time', async () => {
    for (const q of ['What time does your current office close?', 'When does your class end?', 'Aapki shift kitne baje khatam hoti hai?', 'What are your current working hours?']) {
      for (const t of ['6 pm', 'at 6 pm', '6 baje', '9 to 6']) expect(await turn([t], reply('Ok.'), asks(q)), `${q} ${t}`).toEqual([['words', 'reply', 'Ok.', null]]);
    }
    expect(await turn(['6 pm. Can you call me at 7?'], reply('Ok.'), asks('What time does your current office close?'))).toEqual([['again', at('202612281900'), false]]);
  });
  it('to her question about the call it is one', async () => {
    for (const q of ['What time suits you?', 'When can I call you?', 'When are you free?', 'Is there anything else you want to know?', 'Kitne baje call karun?']) {
      expect(await turn(['6 pm'], reply('Ok.'), asks(q)), q).toEqual([['again', at('202612281800'), false]]);
    }
  });
  it('a whole-message time taken back by the next message: the list', async () => {
    for (const p of [reply('Ok.'), { kind: 'book' }]) expect(await turn(['1 pm', "no wait, I can't at 1"], p)).toEqual(LIST);
    // the list of today is out already, or the model itself chose the time question: still not that time
    expect(await turn(['1 pm', "no wait, I can't at 1"], { kind: 'book' }, { before: [her(TODAY_LIST)] })).toEqual(LIST);
    expect(await turn(['6 pm'], { kind: 'book' }, asks('What time does your current office close?'))).toEqual(LIST);
    expect(await turn(['1 pm', "no wait, I can't at 1", '3 pm'], reply('Ok.'))).toEqual([['again', at('202612281500'), false]]);
  });
});

describe('no loop', () => {
  it('the list of today is not sent again without a new time', async () => {
    for (const t of ['When can you call?', 'koi aur time milega?']) {
      expect(await turn([t], reply('Ok.'), { before: [her(TODAY_LIST)] }), t).toEqual([['words', 'reply', 'Ok.', null]]);
      expect(await turn([t], reply('Ok.'), { before: [her(TODAY_LIST), { from: 'candidate', kind: 'text', text: 'ok' }, herWords('Sure.')] }), t).toEqual([['words', 'reply', 'Ok.', null]]);
      expect(await turn([t], reply('Ok.'), { before: [her('bklist_20261227_00007fe0')] }), t).toEqual(LIST);
    }
  });
  it('the time that is being asked right now is not a new one; another one is', async () => {
    expect(await turn(['7 pm today works, right?'], reply('Ok.'), { before: [her('bkask_202612281900')] })).toEqual([['words', 'reply', 'Ok.', null]]);
    expect(await turn(['7 pm today is fixed, right?'], reply('Ok.'), { before: [her('bkok_202612281900')] })).toEqual([['again', at('202612281900'), false]]);
  });
  it('the time that is booked, or the tomorrow she promised, is not new without a question', async () => {
    const words = [['words', 'reply', 'Ok.', null]];
    for (const c of ['bkok_202612281700', 'bkmoved_202612281700', 'bkhave_202612281700']) {
      for (const t of ['Perfect, 5 pm works', 'call me at 5 pm', 'Great, talk at 5 pm today']) expect(await turn([t], reply('Ok.'), { before: [her(c)] }), `${c} ${t}`).toEqual(words);
      expect(await turn(['Can we do 6 pm?'], reply('Ok.'), { before: [her(c)] }), c).toEqual([['again', at('202612281800'), false]]);
      expect(await turn(['5 pm is fixed, right?'], reply('Ok.'), { before: [her(c)] }), c).toEqual([['again', at('202612281700'), false]]);
    }
    for (const c of ['tomorrow', 'already_tomorrow', 'tap_tomorrow']) {
      expect(await turn(['Ok, tomorrow works for the call'], reply('Ok.'), { before: [her(c)] }), c).toEqual(words);
      expect(await turn(['Ok, call me tomorrow at 5 pm'], reply('Ok.'), { before: [her(c)] }), c).toEqual([['again', at('202612291700'), false]]);
    }
  });
  it('"7 instead" behind a question for Wednesday is Wednesday', async () => {
    expect(await turn(['Can we do 7 instead?'], reply('Ok.'), { before: [her('bkask_202612301700')] })).toEqual([['again', at('202612301900'), false]]);
    expect(await turn(['Can we do 7 today instead?'], reply('Ok.'), { before: [her('bkask_202612301700')] })).toEqual([['again', at('202612281900'), false]]);
  });
});

describe('a question about the job in the same turn', () => {
  const said = ['What is the shift? And can we do tomorrow at 5?'];
  it('her answer goes in front, without a button, a day or a promise', async () => {
    expect(await turn(said, reply('The shift is 12 PM to 9 PM. Tap *Call me tomorrow* and I will call you then.')))
      .toEqual([['led', 'again', at('202612291700'), false, 'The shift is 12 PM to 9 PM.']]);
    expect(await turn(['What is the shift? When can you call?'], reply('The shift is 12 PM to 9 PM.'))).toEqual([['led', 'book', 'none', false, 'The shift is 12 PM to 9 PM.']]);
  });
  it('no answer: the time goes, and the team sees the question', async () => {
    expect(await turn(said, { kind: 'handoff', text: "I don't have that detail." })).toEqual([['led', 'again', at('202612291700'), true, "I don't have that detail."]]);
    for (const p of [{ kind: 'handoff' }, { kind: 'fallback', code: 'x' }, reply('Tap Call me now.')]) expect(await turn(said, p)).toEqual([['again', at('202612291700'), true]]);
    expect(await turn(['What is the pay? When can you call?'], { kind: 'handoff' })).toEqual([['again', { k: 'ask' }, true]]);
  });
  it('nothing else asked: no words of hers', async () => {
    expect(await turn(['I live in Pune. Can we do 7?'], reply('Pune is a nice city.'))).toEqual([['again', at('202612281900'), false]]);
  });
  it('N70: "are you an AI?" is answered in front of it', async () => {
    expect(await turn(['Are you an AI? Can we do 7?'], reply('Ok.'))).toEqual([['led', 'again', at('202612281900'), false, REPLY_AI_DISCLOSURE]]);
  });
  it('never longer than the database takes', async () => {
    const long = `${'The role is about helping working people find a course. '.repeat(5)}${'It is an office role in Pune with a team lead. '.repeat(3)}`;
    const [c] = await turn(said, reply(long));
    expect(String((c as unknown[])[4]).length).toBeLessThanOrEqual(300);
  });
});

describe('with everyday times or natural chat off: exactly the turn of before', () => {
  it('her words, for every sentence', async () => {
    for (const [said] of [...ASKED_60, ...FRESH_ASKED, ...THIRD_ASKED, ...HARDER, ...LATER_ASKED, ...TURNED, ...CANCELS]) {
      for (const item of [{ times: false }, { times: undefined }, { natural: undefined, times: undefined }]) {
        expect(await turn(typeof said === 'string' ? [said] : said, reply('My own words.'), { item }), String(said)).toEqual([['words', 'reply', 'My own words.', null]]);
      }
    }
  });
});
