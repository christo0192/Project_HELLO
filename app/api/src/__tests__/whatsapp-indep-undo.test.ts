/**
 * Conversations over the real path (webhook, database, chat, sender), natural chat on: "cancel the call", withdrawals, two
 * applications on one number, and an answer before the time buttons (0271). Invented people and sentences.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as T from './support/whatsapp-indep-says.js';
import { PGLITE_DIR, World, type Person, type Scene, type Shown } from './support/whatsapp-indep-world.js';

const ON = { env: true, db: true };
const TUE = '2026-11-03 14:00';
const DAY_END = '2026-11-03 21:00';
const CANCELLED = /cancel/i;
const HAVE = /^Your call is booked for/;
const ROLE = /^You have more than one application with us\. Which one is this about\?/;
const CONFIRM_NO = /not interested/i;
const words = (out: Shown[]) => out.map((o) => o.text);
const last = (out: Shown[]) => out[out.length - 1]!;

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!PGLITE_DIR)('what a candidate takes back, natural chat on', () => {
  let w: World;
  beforeAll(async () => { w = await World.open(); }, 900_000);
  afterAll(async () => { await w?.close(); });
  const scene = (start: string, run: (s: Scene) => Promise<void>, sw = ON) => async () => { await w.scene(sw, start, run); };
  const say = async (s: Scene, p: Person, text: string, wait = 12): Promise<Shown[]> => { s.advance(20); await s.says(p, text); return s.wait(wait); };
  const book = async (s: Scene, p: Person, when: string): Promise<void> => {
    const ask = await say(s, p, when);
    s.advance(5);
    await s.taps(p, last(ask), 'Yes, call then');
    await s.wait();
    expect(await s.booking(p)).not.toBeNull();
  };
  const two = async (s: Scene) => {
    const a = await s.asked({ title: 'Sales Advisor' });
    const b = await s.asked({ title: 'Account Manager', same: a });
    s.advance(600);
    return { a, b };
  };

  describe('cancel the call', () => {
    it.each(['Cancel the call at 5', 'cancel the call', 'cancel it please', 'Please cancel my 5 pm call, I got busy', '5 baje wali call cancel kar do', 'कॉल कैंसिल कर दो'])(
      'booked for 5 PM, "%s": cancelled, no call today', (text) => scene(TUE, async (s) => {
        const p = await s.asked({});
        await book(s, p, 'today 5 pm');
        const out = await say(s, p, text);
        expect(out).toHaveLength(1);
        expect(last(out).text).toMatch(CANCELLED);
        expect(last(out).text).not.toMatch(HAVE);
        expect(await s.booking(p)).toBeNull();
        expect(await s.ringsBefore(p, DAY_END)).toBeNull();
        expect(s.turns).toHaveLength(0);
      })());
    it('another time than the booked one: the booking with its buttons, nothing cancelled', scene(TUE, async (s) => {
      const p = await s.asked({});
      await book(s, p, 'today 5 pm');
      const out = await say(s, p, 'cancel the call at 7 pm');
      expect(out).toHaveLength(1);
      expect(last(out).text).toMatch(HAVE);
      expect(await s.booking(p)).toBe('2026-11-03 17:00');
    }));
    it.each(["don't cancel the call", 'what happens if I cancel the call?'])('"%s" cancels nothing', (text) => scene(TUE, async (s) => {
      const p = await s.asked({});
      await book(s, p, 'today 5 pm');
      await say(s, p, text);
      expect(await s.booking(p)).toBe('2026-11-03 17:00');
    })());
    it.each(['cancel the call', 'Cancel the call at 5', 'aaj ki call cancel kar do'])('nothing booked, a call due today, "%s": tomorrow instead', (text) => scene(TUE, async (s) => {
      const p = await s.asked({});
      s.advance(3600);
      const out = await say(s, p, text);
      expect(words(out)).toEqual([T.TOMORROW]);
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
    })());
    it('said again after "tomorrow": are you not interested, and the call waits', scene(TUE, async (s) => {
      const p = await s.asked({});
      s.advance(3600);
      await say(s, p, 'cancel the call');
      s.advance(120);
      const out = await say(s, p, 'no, cancel the call');
      expect(last(out).text).toMatch(CONFIRM_NO);
      expect(await s.ringsBefore(p, '2026-11-04 12:00')).toBeNull();
      expect(await s.flagged(p)).toBe(true);
    }));
    it('their call is over: said so', scene(TUE, async (s) => {
      const p = await s.asked({});
      await s.screened(p);
      expect(words(await say(s, p, 'cancel the call'))).toEqual([T.T8]);
    }));
    it('two applications, one with the booking: that one, the other stays', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, 'today 5 pm');
      const ask = await say(s, a, 'Sales Advisor');
      await s.taps(a, last(ask), 'Yes, call then');
      await s.wait();
      expect(await s.booking(a)).toBe('2026-11-04 17:00');
      const out = await say(s, a, 'cancel the call at 5');
      expect(last(out).text).toMatch(CANCELLED);
      expect([await s.booking(a), await s.booking(b)]).toEqual([null, null]);
      expect((await s.thread(b)).closed_reason ?? null).toBeNull();
    }));
    it('natural chat off: as before', scene(TUE, async (s) => {
      const p = await s.asked({});
      await book(s, p, 'today 5 pm');
      await say(s, p, 'cancel the call');
      expect(await s.booking(p)).toBe('2026-11-03 17:00');
    }, { env: false, db: false }));
  });

  describe('withdrawals', () => {
    it.each(["I'd like to withdraw my application for the Account Manager role", 'Account Manager wali job ki application cancel kar do', "Don't call me for the account manager job", 'No calls for the account manager role please'])(
      'two applications, "%s": that one closes, the other stays', (text) => scene(TUE, async (s) => {
        const { a, b } = await two(s);
        const out = await say(s, a, text);
        expect(words(out)).toEqual([T.NOT_INTERESTED]);
        expect(await s.thread(b)).toMatchObject({ answer: 'no', closed_reason: 'whatsapp_not_interested', needs_team: true });
        expect(await s.ringsBefore(b, '2026-11-06 21:00')).toBeNull();
        const other = await s.thread(a);
        expect([other.answer ?? null, other.closed_reason ?? null, other.pending_confirm ?? null]).toEqual([null, null, null]);
        expect(await s.ringsBefore(a, '2026-11-06 21:00')).not.toBeNull();
        expect(await s.suppressed(a)).toBe(false);
      })());
    it('"is that done now?" after it: the same text, never a call to come', scene(TUE, async (s) => {
      const { a } = await two(s);
      await say(s, a, 'I want to withdraw my application for the Account Manager role');
      s.advance(120);
      expect(words(await say(s, a, 'is that done now?'))).toEqual([T.NOT_INTERESTED]);
      expect(s.turns).toHaveLength(0);
    }));
    it('no job named: which one, no call meanwhile; the choice closes that one', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      const ask = await say(s, a, 'I would like to withdraw my application');
      expect(last(ask).text).toMatch(ROLE);
      expect((await s.call(a)).rings || (await s.call(b)).rings).toBe(false);
      await s.taps(a, last(ask), last(ask).buttons.find((x) => x.includes('Account'))!);
      expect(words(await s.wait())).toEqual([T.NOT_INTERESTED]);
      expect((await s.thread(b)).answer).toBe('no');
      expect((await s.thread(a)).answer ?? null).toBeNull();
    }));
    it('a job nobody of us has: the question, nothing closed', scene(TUE, async (s) => {
      const p = await s.asked({ title: 'Sales Advisor' });
      const out = await say(s, p, 'I want to withdraw my application for the data analyst role');
      expect(last(out).text).toMatch(CONFIRM_NO);
      expect((await s.thread(p)).closed_reason ?? null).toBeNull();
      expect((await s.call(p)).rings).toBe(false);
      expect(await s.flagged(p)).toBe(true);
    }));
    it('one application, plain words: closed', scene(TUE, async (s) => {
      const p = await s.asked({});
      expect(words(await say(s, p, 'Please withdraw my application. I got another offer.'))).toEqual([T.NOT_INTERESTED]);
      expect((await s.thread(p)).answer).toBe('no');
    }));
    it('among other words: the question, the call waits, the team sees it', scene(TUE, async (s) => {
      const p = await s.asked({});
      const out = await say(s, p, 'After talking to my family I have decided on withdrawing my candidature for this role');
      expect(last(out).text).toMatch(CONFIRM_NO);
      expect((await s.call(p)).rings).toBe(false);
      expect(await s.flagged(p)).toBe(true);
    }));
    it('"don\'t call me" with two applications is still about the whole number', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, "please don't call me again");
      expect((await s.call(a)).rings || (await s.call(b)).rings).toBe(false);
      const t = [await s.thread(a), await s.thread(b)];
      expect(t.some((x) => x.pending_confirm === 'stop' || x.opted_out_at !== null)).toBe(true);
    }));
    it('"only for the account manager job" to the STOP question: that one closes, the number is not stopped', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, 'please stop calling me during office hours');
      const out = await say(s, a, 'only for the account manager job, please confirm');
      expect(words(out)).toEqual([T.NOT_INTERESTED]);
      expect((await s.thread(b)).answer).toBe('no');
      expect((await s.thread(a)).pending_confirm ?? null).toBeNull();
      expect((await s.thread(b)).pending_confirm ?? null).toBeNull();
      expect(await s.suppressed(a)).toBe(false);
    }));
    it('after a STOP nothing is sent; the team sees what they write', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, 'stop');
      expect(await say(s, a, 'only for the account manager job, please confirm')).toEqual([]);
      expect(await s.flagged(a) || await s.flagged(b)).toBe(true);
    }));
  });

  describe('two applications: she stays with the job they talk about', () => {
    it('after a call about one job a question is about that job; naming the other one moves to it', scene(TUE, async (s) => {
      const { a } = await two(s);
      await s.screened(a);
      s.model({ action: 'reply', reply: 'It is a day shift.' });
      const out = await say(s, a, 'what are the hours?');
      expect(out).toHaveLength(1);
      expect((s.turns.at(-1)!.user.job as { title: string }).title).toBe('Sales Advisor');
      s.advance(120);
      await say(s, a, 'and what about the account manager role?');
      expect((s.turns.at(-1)!.user.job as { title: string }).title).toBe('Account Manager');
      s.advance(120);
      await say(s, a, 'is it in the office?');
      expect((s.turns.at(-1)!.user.job as { title: string }).title).toBe('Account Manager');
    }));
  });
});
