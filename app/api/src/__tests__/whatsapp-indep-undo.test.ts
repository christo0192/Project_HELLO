/**
 * Conversations over the real path (webhook, database, chat, sender), natural chat on: "cancel the call", withdrawals, two
 * applications on one number, and an answer before the time buttons (0271). Invented people and sentences.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as T from './support/whatsapp-indep-says.js';
import { PGLITE_DIR, World, type Person, type Scene, type Shown } from './support/whatsapp-indep-world.js';

const ON = { env: true, db: true };
const TUE = '2026-11-03 14:00';
const DAY_END = '2026-11-03 21:00';
/** The second application is asked the next morning. */
const NEXT_END = '2026-11-04 21:00';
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
    const pick = (o: Shown, title: string): string => o.buttons.find((x) => x.includes(title))!;
    it('F1: another line waits beside the withdrawal: the choice still closes that job, and the line gets its answer', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      s.model({ action: 'reply', reply: 'It is a full-time role.' });
      await s.says(a, 'Is it full time?');
      s.advance(1);
      const ask = (await say(s, a, 'I would like to withdraw my application')).filter((x) => ROLE.test(x.text)).pop()!;
      expect((await s.call(a)).rings || (await s.call(b)).rings).toBe(false);
      s.advance(3);
      await s.taps(a, ask, pick(ask, 'Account'));
      const out = words(await s.wait(30));
      expect(out).toContain(T.NOT_INTERESTED);
      expect(out.some((x) => /didn.t get that/i.test(x))).toBe(false);
      expect(s.turns.some((t) => t.unanswered.includes('Is it full time?'))).toBe(true);
      expect((await s.thread(b)).answer).toBe('no');
      expect((await s.thread(a)).answer ?? null).toBeNull();
      expect(await s.ringsBefore(b, '2026-11-06 21:00')).toBeNull();
      expect(await s.ringsBefore(a, '2026-11-04 21:00')).not.toBeNull();
    }));
    it('F1: no answer to "which one?": neither job rings before the next calling day', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, 'I would like to withdraw my application');
      expect(await s.ringsBefore(a, NEXT_END)).toBeNull();
      expect(await s.ringsBefore(b, NEXT_END)).toBeNull();
      expect(await s.flagged(a) || await s.flagged(b)).toBe(true);
    }));
    it('F1: a booked call waits too, and comes back when the other job was meant', scene(TUE, async (s) => {
      const a = await s.asked({ title: 'Sales Advisor' });
      await book(s, a, 'today 5 pm');
      const b = await s.asked({ title: 'Account Manager', same: a });
      s.advance(600);
      const ask = last(await say(s, a, 'I would like to withdraw my application'));
      expect(ask.text).toMatch(ROLE);
      expect((await s.thread(a)).pending_confirm).toBe('no');
      await s.taps(a, ask, pick(ask, 'Account'));
      await s.wait();
      expect((await s.thread(b)).answer).toBe('no');
      expect((await s.thread(a)).pending_confirm ?? null).toBeNull();
      expect(await s.booking(a)).toBe('2026-11-03 17:00');
    }));
    it('F1: an old withdrawal does not come back at a later choice', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      const ask = last(await say(s, a, 'I would like to withdraw my application'));
      await s.taps(a, ask, pick(ask, 'Account'));
      await s.wait();
      s.advance(300);
      s.model({ action: 'reply', reply: 'The role is in Pune.' });
      await s.taps(a, ask, pick(ask, 'Sales'));
      await s.wait(30);
      expect((await s.thread(a)).answer ?? null).toBeNull();
      expect((await s.thread(b)).answer).toBe('no');
    }));
    it('F1: they wrote on before they chose: asked once more, nothing closed', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      const ask = last(await say(s, a, 'I would like to withdraw my application'));
      s.model({ action: 'reply', reply: 'The role is in Pune.' });
      await say(s, a, 'hmm wait, let me think about my options here', 30);
      await s.taps(a, ask, pick(ask, 'Account'));
      const out = await s.wait(30);
      expect(words(out).some((x) => CONFIRM_NO.test(x))).toBe(true);
      expect((await s.thread(b)).closed_reason ?? null).toBeNull();
      expect(await s.ringsBefore(a, NEXT_END)).toBeNull();
      expect(await s.ringsBefore(b, NEXT_END)).toBeNull();
    }));
    it('a typed "call me now" after "which one?": the choice is about the call, nothing is withdrawn', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, 'I would like to withdraw my application');
      const ask = last(await say(s, a, 'call me now'));
      expect(ask.text).toMatch(ROLE);
      await s.taps(a, ask, pick(ask, 'Sales'));
      const out = words(await s.wait(30));
      expect(out.length).toBeGreaterThan(0);
      expect(out.some((x) => CONFIRM_NO.test(x) || x === T.NOT_INTERESTED)).toBe(false);
      const t = await s.thread(a);
      expect([t.answer ?? null, t.closed_reason ?? null, t.pending_confirm ?? null]).toEqual([null, null, null]);
      expect(await s.ringsBefore(a, NEXT_END)).not.toBeNull();
      expect((await s.thread(b)).closed_reason ?? null).toBeNull();
    }));
    it('[Call me now] after "which one?", then the job on the old question: not closed, the call comes', scene(TUE, async (s) => {
      const { a } = await two(s);
      const notice = s.shown()[0]!;
      const ask = last(await say(s, a, 'I would like to withdraw my application'));
      await s.taps(a, notice, 'Call me now');
      await s.wait();
      s.advance(5);
      await s.taps(a, ask, pick(ask, 'Sales'));
      const out = words(await s.wait(30));
      expect(out.some((x) => CONFIRM_NO.test(x) || x === T.NOT_INTERESTED)).toBe(false);
      expect((await s.thread(a)).closed_reason ?? null).toBeNull();
      expect(await s.ringsBefore(a, NEXT_END)).not.toBeNull();
    }));
    it.each(['I am in a meeting, will reply after 5', 'I will let you know by 6 pm', 'I am at work till 6 pm'])(
      'a time that asks for no call after "which one?" ("%s"): the withdrawal stays, no call today', (text) => scene(TUE, async (s) => {
        await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
        const { a, b } = await two(s);
        const first = last(await say(s, a, 'I would like to withdraw my application'));
        const ask = (await say(s, a, text, 30)).filter((x) => ROLE.test(x.text)).pop() ?? first;
        await s.taps(a, ask, pick(ask, 'Sales'));
        expect(words(await s.wait(30)).some((x) => CONFIRM_NO.test(x))).toBe(true);
        expect(await s.ringsBefore(a, NEXT_END)).toBeNull();
        expect(await s.ringsBefore(b, NEXT_END)).toBeNull();
      })());
    it.each(['I am at work till 6 pm', 'I am in a meeting till 5', 'will reply after 5'])(
      'withdrawal, "which one?", "%s" and no choice: neither job rings that day', (text) => scene(TUE, async (s) => {
        await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
        const { a, b } = await two(s);
        await say(s, a, 'I would like to withdraw my application');
        for (let i = 0; i < 3; i += 1) {   // asked again, asked again, then the chat takes it
          await say(s, a, text, 30);
          expect([await s.ringsBefore(a, NEXT_END), await s.ringsBefore(b, NEXT_END)], `after ${i + 1}`).toEqual([null, null]);
        }
      })());
    it('F4: words we did not read, and the model gives nothing after the choice: the question, no call today', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
      s.modelFails(20);
      const ask = (await say(s, a, 'Kindly take one of these jobs off, I do not want it', 30)).find((x) => ROLE.test(x.text));
      expect(ask).toBeDefined();
      await s.taps(a, ask!, pick(ask!, 'Account'));
      const out = words(await s.wait(30));
      s.modelFails(0);
      expect(out.some((x) => CONFIRM_NO.test(x))).toBe(true);
      expect(out.some((x) => /didn.t get that/i.test(x))).toBe(false);
      expect((await s.thread(b)).closed_reason ?? null).toBeNull();
      expect(await s.flagged(b)).toBe(true);
      expect(await s.ringsBefore(b, NEXT_END)).toBeNull();
      expect(await s.ringsBefore(a, NEXT_END)).toBeNull();
    }));
    it('"remove me from <job>", the other one still wanted: that one closes at once', scene(TUE, async (s) => {
      const a = await s.asked({ title: 'Admissions Counsellor' });
      const b = await s.asked({ title: 'Content Operations Analyst', same: a });
      s.advance(600);
      expect(words(await say(s, a, 'hi, pls remove me from admissions counsellor. the content operations one i still want'))).toEqual([T.NOT_INTERESTED]);
      expect([(await s.thread(a)).answer ?? null, (await s.thread(b)).closed_reason ?? null]).toEqual(['no', null]);
      expect(await s.ringsBefore(b, NEXT_END)).not.toBeNull();
    }));
    it.each([
      ['content operations wala mat rakho mera, admissions counsellor chalega'], ['मुझे कंटेंट वाली नौकरी नहीं करनी, काउंसलर वाली ठीक है']])(
      'F-6: "%s": the content job goes, the model is not needed', (text) => scene(TUE, async (s) => {
        await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
        const a = await s.asked({ title: 'Admissions Counsellor' });
        const b = await s.asked({ title: 'Content Operations Analyst', same: a });
        s.advance(600);
        s.modelFails(20);
        const ask = (await say(s, a, text, 30)).find((x) => ROLE.test(x.text));
        if (ask !== undefined) {
          await s.taps(a, ask, pick(ask, 'Content'));
          await s.wait(30);
        }
        s.modelFails(0);
        expect(await s.ringsBefore(b, NEXT_END)).toBeNull();
        expect((await s.thread(a)).closed_reason ?? null).toBeNull();
        const t = await s.thread(b);
        expect(t.closed_reason === 'whatsapp_not_interested' || t.pending_confirm === 'no').toBe(true);
      })());
    const NOT_READ = 'that content thing is really nothing I see myself in';
    const dead = async (s: Scene, text: string): Promise<{ a: Person; b: Person; out: Shown[] }> => {
      await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
      const a = await s.asked({ title: 'Admissions Counsellor' });
      const b = await s.asked({ title: 'Content Operations Analyst', same: a });
      s.advance(600);
      s.modelFails(20);
      let ask = (await say(s, a, text, 30)).find((x) => ROLE.test(x.text));
      if (ask === undefined) ask = (await say(s, a, 'one of the jobs', 30)).find((x) => ROLE.test(x.text));
      expect(ask).toBeDefined();
      await s.taps(a, ask!, pick(ask!, 'Content'));
      const out = await s.wait(30);
      s.modelFails(0);
      return { a, b, out };
    };
    it('F-6: words nobody understands, the choice, and a dead model: the same text, no call before the next calling day, the team sees it', scene(TUE, async (s) => {
      const { a, b, out } = await dead(s, NOT_READ);
      expect(out).toHaveLength(1);
      expect(last(out).text).toMatch(/didn.t get that/i);
      expect([await s.ringsBefore(a, NEXT_END), await s.ringsBefore(b, NEXT_END)]).toEqual([null, null]);
      expect(await s.flagged(b)).toBe(true);
      expect([(await s.thread(a)).closed_reason ?? null, (await s.thread(b)).closed_reason ?? null]).toEqual([null, null]);
    }));
    it('F-6: afterwards a message we understand goes its usual way', scene(TUE, async (s) => {
      const { a, b } = await dead(s, NOT_READ);
      await say(s, a, 'please call me now', 30);
      expect(await s.ringsBefore(b, NEXT_END), 'the job they chose').not.toBeNull();
      expect(await s.ringsBefore(a, NEXT_END)).toBeNull();
    }));
    it.each(['call me now for that content thing', 'I am free for that content thing, call me'])('F-6: a call asked for beside it ("%s"): nothing waits', (text) => scene(TUE, async (s) => {
      const { a, b } = await dead(s, text);
      expect([await s.ringsBefore(a, NEXT_END), await s.ringsBefore(b, NEXT_END)].some((x) => x !== null)).toBe(true);
    })());
    it('F-6: one application and a dead model: as before, the call comes', scene(TUE, async (s) => {
      const p = await s.asked({});
      s.modelFails(20);
      await say(s, p, NOT_READ, 30);
      s.modelFails(0);
      expect(await s.ringsBefore(p, DAY_END)).not.toBeNull();
    }));
    it.each(['got placed elsewhere, neither of your 2 roles for me now', 'मैं अब किसी भी नौकरी के लिए नहीं आ रहा, दोनों आवेदन बंद कर दीजिए', 'dono application band kar do'])(
      'F-7: "%s": both close at once', (text) => scene(TUE, async (s) => {
        const { a, b } = await two(s);
        expect(words(await say(s, a, text)).every((x) => x === T.NOT_INTERESTED)).toBe(true);
        expect([(await s.thread(a)).answer, (await s.thread(b)).answer]).toEqual(['no', 'no']);
        expect([await s.ringsBefore(a, '2026-11-06 21:00'), await s.ringsBefore(b, '2026-11-06 21:00')]).toEqual([null, null]);
        expect(await s.suppressed(a)).toBe(false);
      })());
    it.each(['call mat karna aaj, kal subah karna', 'कॉल मत करना आज, कल सुबह करना'])('"%s": no call today, times of tomorrow, no question about all calls', (text) => scene(TUE, async (s) => {
      await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
      const p = await s.asked({});
      const out = await say(s, p, text);
      expect(out).toHaveLength(1);
      expect((await s.thread(p)).pending_confirm ?? null).toBeNull();
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
      expect(await s.ringsBefore(p, NEXT_END)).not.toBeNull();
    })());
    it.each([{ env: true, db: true, times: false }, { env: true, db: false, times: true }])('with a switch off ("%o") "call mat karna aaj, kal subah karna" is the question about all calls, as before', ({ env, db, times }) => scene(TUE, async (s) => {
      await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = $1 where control_key = 'default'`, [times]);
      const p = await s.asked({});
      await say(s, p, 'call mat karna aaj, kal subah karna');
      expect((await s.thread(p)).pending_confirm).toBe('stop');
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
    }, { env, db })());
    it.each(["don't call me today and tomorrow ok"])('"%s": the question about all calls', (text) => scene(TUE, async (s) => {
      await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
      const p = await s.asked({});
      await say(s, p, text);
      expect((await s.thread(p)).pending_confirm).toBe('stop');
      expect((await s.thread(p)).closed_reason ?? null).toBeNull();
    })());
    describe('"withdraw my application, never call me again" (0272)', () => {
      const STOP_ASK = /^Do you want us to stop all calls and messages to this number/;
      const WEEK = '2026-11-10 21:00';
      const FILE = (name: string) => readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
      const times = () => w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
      const pending = async (s: Scene, ...ps: Person[]) => { const r = []; for (const p of ps) r.push((await s.thread(p)).pending_confirm ?? null); return r; };
      const closed = async (s: Scene, ...ps: Person[]) => { const r = []; for (const p of ps) r.push((await s.thread(p)).closed_reason ?? null); return r; };
      const quiet = async (s: Scene, ...ps: Person[]) => { for (const p of ps) expect(await s.ringsBefore(p, WEEK)).toBeNull(); };
      const twoDays = async (s: Scene) => { for (let h = 0; h < 50; h += 5) { s.advance(5 * 3600); await s.wait(); } };
      it.each([
        ['withdraw my application, never call me again', 'tap'], ['Please withdraw my application and never call me again', 'typed'],
        ['mera application band karo, dobara call mat karna', 'tap'], ['मेरी एप्लीकेशन हटा दो, मुझे कभी कॉल मत करना', 'typed'],
        ["I don't want any job, stop calling me", 'tap'], ['mujhe koi job nahi chahiye, phone mat karna', 'typed'],
      ] as const)('one application, "%s": closed at once, one message, the team sees it; then "stop" (%s)', (text, how) => scene(TUE, async (s) => {
        await times();
        const p = await s.asked({});
        const out = await say(s, p, text);
        expect(out).toHaveLength(1);
        expect(last(out).text).toMatch(STOP_ASK);
        expect((await s.thread(p)).answer).toBe('no');
        expect(await closed(s, p)).toEqual(['whatsapp_not_interested']);
        expect(await pending(s, p)).toEqual(['stop']);
        expect(await s.flagged(p)).toBe(true);
        expect(await s.suppressed(p)).toBe(false);
        s.advance(5);
        if (how === 'tap') await s.taps(p, last(out), 'Stop all calls');
        else await s.says(p, 'stop');
        await s.wait();
        expect(await s.suppressed(p)).toBe(true);
        await quiet(s, p);
      })());
      it.each(['withdraw both, never call me again', 'dono application band kar do, call mat karna'])('two applications, "%s": both closed, one message; yes is do not call', (text) => scene(TUE, async (s) => {
        await times();
        const { a, b } = await two(s);
        const out = await say(s, a, text);
        expect(words(out)).toHaveLength(1);
        expect(last(out).text).toMatch(STOP_ASK);
        expect([(await s.thread(a)).answer, (await s.thread(b)).answer]).toEqual(['no', 'no']);
        expect([await s.flagged(a), await s.flagged(b)]).toEqual([true, true]);
        await say(s, a, 'yes');
        expect([await s.suppressed(a), await s.suppressed(b)]).toEqual([true, true]);
        await quiet(s, a, b);
      })());
      it('the named one closes, the other waits; no answer: neither ever rings', scene(TUE, async (s) => {
        const { a, b } = await two(s);
        const out = await say(s, a, 'withdraw my application for the Sales Advisor role, never call me again');
        expect(out).toHaveLength(1);
        expect(last(out).text).toMatch(STOP_ASK);
        expect((await s.thread(a)).answer).toBe('no');
        expect(await closed(s, b)).toEqual([null]);
        expect(await pending(s, b)).toEqual(['stop']);
        expect(await s.ringsBefore(b, NEXT_END)).toBeNull();
        await twoDays(s);
        await quiet(s, a, b);
        expect([await s.suppressed(a), await s.suppressed(b)]).toEqual([false, false]);
      }));
      it('two applications and not clear which: nothing closed, neither rings, both flagged; no answer: neither ever rings', scene(TUE, async (s) => {
        const { a, b } = await two(s);
        const out = await say(s, a, 'withdraw my application, never call me again');
        expect(out).toHaveLength(1);
        expect(last(out).text).toMatch(STOP_ASK);
        expect(await closed(s, a, b)).toEqual([null, null]);
        expect(await pending(s, a, b)).toEqual(['stop', 'stop']);
        expect([await s.flagged(a), await s.flagged(b)]).toEqual([true, true]);
        await twoDays(s);
        await quiet(s, a, b);
      }));
      it.each(['tap', 'no'] as const)('closed, then "not all calls" (%s): it stays closed and rings nobody, the team sees it', (how) => scene(TUE, async (s) => {
        const p = await s.asked({});
        const out = await say(s, p, 'withdraw my application, never call me again');
        await w.db.query('update screening_v2.whatsapp_threads set needs_team = false');
        s.advance(5);
        if (how === 'tap') await s.taps(p, last(out), 'Call me later');
        else await s.says(p, 'no');
        expect(words(await s.wait())).toEqual([T.NOT_INTERESTED]);
        expect(await closed(s, p)).toEqual(['whatsapp_not_interested']);
        expect(await pending(s, p)).toEqual([null]);
        expect(await s.flagged(p)).toBe(true);
        expect(await s.suppressed(p)).toBe(false);
        await quiet(s, p);
      })());
      it('without that message both ring (the control of the scenes here)', scene(TUE, async (s) => {
        const { a, b } = await two(s);
        expect(await s.ringsBefore(a, WEEK)).not.toBeNull();
        expect(await s.ringsBefore(b, WEEK)).not.toBeNull();
      }));
      it('one of two closed, then "Call me later": the closed one stays closed, the other may ring from the next day', scene(TUE, async (s) => {
        const { a, b } = await two(s);
        const out = await say(s, a, 'withdraw my application for the Sales Advisor role, never call me again');
        s.advance(5);
        await s.taps(a, last(out), 'Call me later');
        await s.wait();
        expect(await pending(s, a, b)).toEqual([null, null]);
        await quiet(s, a);
        expect(await s.ringsBefore(b, WEEK)).toBe('2026-11-05 09:10');   // they wrote on the 4th
        expect([await s.flagged(a), await s.flagged(b)]).toEqual([true, true]);
      }));
      it('not clear which, then "Call me later": nothing today, no question left open', scene(TUE, async (s) => {
        const { a, b } = await two(s);
        const out = await say(s, a, 'withdraw my application, never call me again');
        s.advance(5);
        await s.taps(a, last(out), 'Call me later');
        await s.wait();
        expect(await pending(s, a, b)).toEqual([null, null]);
        expect([await s.ringsBefore(a, NEXT_END), await s.ringsBefore(b, NEXT_END)]).toEqual([null, null]);
        expect([await s.flagged(a), await s.flagged(b)]).toEqual([true, true]);
      }));
      it('a booked call goes at once', scene(TUE, async (s) => {
        const p = await s.asked({});
        await book(s, p, 'today 5 pm');
        expect(words(await say(s, p, 'withdraw my application, never call me again'))).toHaveLength(1);
        expect(await s.booking(p)).toBeNull();
        expect((await s.cycle(p)).terminal_at).not.toBeNull();
        await quiet(s, p);
      }));
      it('a call the team booked for Friday goes too, on both applications', scene(TUE, async (s) => {
        const { a, b } = await two(s);
        for (const p of [a, b]) {
          const r = await s.one(`select screening_v2.schedule_phone_appointment($1, $2, $3, 'hr_manual', null, null, $4) as r`, [p.eng, '2026-11-06T06:30:00Z', '2026-11-06T07:00:00Z', s.now.toISOString()]);
          expect(r.r).toMatchObject({ status: 'ok' });
          expect(await s.booking(p)).toBe('2026-11-06 12:00');
        }
        expect(words(await say(s, a, 'withdraw my application, never call me again'))).toHaveLength(1);
        expect([await s.booking(a), await s.booking(b)]).toEqual([null, null]);
        await twoDays(s);
        await quiet(s, a, b);
      }));
      it('natural chat off: the STOP question and the hold as before, nothing closed', scene(TUE, async (s) => {
        const p = await s.asked({});
        expect(last(await say(s, p, 'withdraw my application, never call me again')).text).toMatch(STOP_ASK);
        expect(await closed(s, p)).toEqual([null]);
        expect(await pending(s, p)).toEqual(['stop']);
        expect(await s.ringsBefore(p, DAY_END)).toBeNull();
      }, { env: false, db: false }));
      it('the database without 0272 and a newer API: the STOP question and the hold, nothing closed', scene(TUE, async (s) => {
        const old = FILE('0271_whatsapp_jobs_cancel.sql');
        const from = old.indexOf('create or replace function screening_v2.whatsapp_natural_pick(');
        await w.db.exec(old.slice(from, old.indexOf('\n$$;', from) + 4));
        const p = await s.asked({});
        expect(last(await say(s, p, 'withdraw my application, never call me again')).text).toMatch(STOP_ASK);
        expect(await closed(s, p)).toEqual([null]);
        expect(await s.ringsBefore(p, DAY_END)).toBeNull();
      }));
      it('applied twice: the same', scene(TUE, async (s) => {
        await w.db.exec(FILE('0272_whatsapp_role_hold.sql'));
        const p = await s.asked({});
        expect(words(await say(s, p, 'withdraw my application, never call me again'))).toHaveLength(1);
        expect((await s.thread(p)).answer).toBe('no');
      }));
    });
    it('"call mat karna aaj, na kal" is still the question about all calls', scene(TUE, async (s) => {
      await w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
      const p = await s.asked({});
      await say(s, p, 'call mat karna aaj, na kal');
      expect((await s.thread(p)).pending_confirm).toBe('stop');
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
    }));
    it('F5: no interview with a machine, in Hinglish: the question, no call', scene(TUE, async (s) => {
      const p = await s.asked({});
      expect(last(await say(s, p, 'main AI ko interview nahi dunga')).text).toMatch(CONFIRM_NO);
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
      expect(await s.flagged(p)).toBe(true);
    }));
    it.each(['Drop both my applications, I took another job', 'dono applications cancel kar do', 'Please withdraw me from everything'])(
      'F2: "%s": both close at once', (text) => scene(TUE, async (s) => {
        const { a, b } = await two(s);
        expect(words(await say(s, a, text)).every((x) => x === T.NOT_INTERESTED)).toBe(true);
        expect([(await s.thread(a)).answer, (await s.thread(b)).answer]).toEqual(['no', 'no']);
        expect(await s.ringsBefore(a, '2026-11-06 21:00')).toBeNull();
        expect(await s.ringsBefore(b, '2026-11-06 21:00')).toBeNull();
      })());
    it('F2: both, but not surely: the question, and neither rings today', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      const out = await say(s, a, 'I am not interested in both jobs');
      expect(last(out).text).toMatch(CONFIRM_NO);
      expect(await s.ringsBefore(a, NEXT_END)).toBeNull();
      expect(await s.ringsBefore(b, NEXT_END)).toBeNull();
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
      expect(JSON.stringify(s.turns.at(-1)!.user)).toContain('Account Manager');
      s.advance(120);
      await say(s, a, 'and what about the account manager role?');
      expect((s.turns.at(-1)!.user.job as { title: string }).title).toBe('Account Manager');
      s.advance(120);
      await say(s, a, 'is it in the office?');
      expect((s.turns.at(-1)!.user.job as { title: string }).title).toBe('Account Manager');
    }));
  });

  describe('in doubt: one question more, and no call that rings', () => {
    it('a question about it, their present job, a friend: nothing closes', scene(TUE, async (s) => {
      const p = await s.asked({});
      s.model({ action: 'reply', reply: 'I will call you later today.' });
      for (const t of ['I missed the call. Will you cancel my application?', 'I am withdrawing from my current role, notice is 30 days', 'my friend wants to withdraw his application']) {
        await say(s, p, t);
        expect((await s.thread(p)).closed_reason, t).toBeNull();
        s.advance(30);
      }
    }));
    it('taken back in the same message: the question, the call waits, nothing is closed', scene(TUE, async (s) => {
      const p = await s.asked({});
      const out = await say(s, p, 'Please cancel my application. No wait, keep it');
      expect(last(out).text).toMatch(CONFIRM_NO);
      expect((await s.thread(p)).closed_reason).toBeNull();
      expect((await s.call(p)).rings).toBe(false);
    }));
    it('put off twice before, then booked: "cancel the call" holds it, and never "Your call is booked"', scene(TUE, async (s) => {
      const p = await s.asked({});
      await book(s, p, 'today 5 pm');
      await s.w.db.query(`update screening_v2.whatsapp_threads t set deferrals = 2, deferral_cycle = e.cycle_number
        from screening_v2.phone_engagements e where e.id = $1 and t.application_link_id = e.application_link_id`, [p.eng]);
      const out = await say(s, p, 'cancel the call');
      expect(out.some((o) => /your call is booked/i.test(o.text))).toBe(false);
      expect(last(out).text).toMatch(CONFIRM_NO);
      expect((await s.thread(p)).needs_team).toBe(true);
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
    }));
    it('"Call me now" pressed and nobody dials yet: "cancel the call" stops it', scene(TUE, async (s) => {
      const p = await s.asked({});
      await s.w.db.query(`update screening_v2.whatsapp_threads set tap_outcome = 'stamped', tap_at = $2, tap_outcome_at = $2, tap_engagement_id = $1
        where application_link_id = $3`, [p.eng, s.now.toISOString(), p.link]);
      s.advance(1);
      const out = await say(s, p, 'cancel the call');
      expect(last(out).text).toBe(T.TOMORROW);
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
    }));
    it('two jobs, the chat is about one, the booking is for the other, only the model understands the cancel: the booking goes', scene(TUE, async (s) => {
      await s.w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`);
      const { a, b } = await two(s);
      const theirs = async () => ((await s.booking(a)) !== null ? a : (await s.booking(b)) !== null ? b : null);
      await say(s, a, 'what is the pay for the sales advisor role?');
      const ask = await say(s, a, 'call me at 5 pm');
      s.advance(5);
      await s.taps(a, last(ask), 'Yes, call then');
      await s.wait();
      const booked = await theirs();
      expect(booked).not.toBeNull();
      const other = booked === a ? b : a;
      await s.w.db.query('update screening_v2.whatsapp_threads set role_until = null where application_link_id = $1', [booked!.link]);
      await s.w.db.query(`update screening_v2.whatsapp_threads set role_until = $2::timestamptz + interval '24 hours' where application_link_id = $1`, [other.link, s.now.toISOString()]);
      s.model({ action: 'cancel_call', reply: '' });
      await say(s, other, 'I cannot be there for it any more, leave it please');
      expect(await s.booking(booked!)).toBeNull();
    }));
    it('"withdraw my application" goes to the job our newest question is about, not to the one they asked about before', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await s.w.db.query(`update screening_v2.whatsapp_threads set role_until = $2::timestamptz + interval '20 hours' where application_link_id = $1`, [a.link, s.now.toISOString()]);
      const q = await say(s, b, `I am thinking about it and may withdraw my application for the ${b.title} role`);
      expect(last(q).text).toMatch(CONFIRM_NO);
      s.advance(5);
      await say(s, b, 'I want to withdraw my application');
      expect((await s.thread(b)).closed_reason).not.toBeNull();
      expect((await s.thread(a)).closed_reason).toBeNull();
    }));
    it('they named a job, then Lexy wrote about an interview: "withdraw my application" does not close that job', scene(TUE, async (s) => {
      const a = await s.asked({ title: 'Sales Advisor' });
      await s.screened(a);
      s.advance(600);
      await say(s, a, 'what is the pay for the sales advisor role?');
      await s.w.db.query(`update screening_v2.whatsapp_threads set role_until = $2::timestamptz + interval '24 hours' where application_link_id = $1`, [a.link, s.now.toISOString()]);
      s.advance(600);
      const l = await s.invited({ same: a, title: 'Account Manager' });
      expect((await s.thread(a)).closed_reason).toBeNull();
      await say(s, l, 'Please withdraw my application');
      expect((await s.thread(a)).closed_reason).toBeNull();
    }));
    it('a colleague holds the chat: no question of ours, no call today, the team sees it', scene(TUE, async (s) => {
      const p = await s.asked({});
      await s.w.db.query(`update screening_v2.whatsapp_threads set staff_quiet_until = $2::timestamptz + interval '1 hour', needs_team = false where application_link_id = $1`, [p.link, s.now.toISOString()]);
      const out = await say(s, p, 'I withdraw my application, unless the salary is better');
      expect(out).toHaveLength(0);
      expect((await s.thread(p)).needs_team).toBe(true);
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
    }));
    it.each([['no thanks', true], ['no', true], ['not now', false], ['later', false], ['busy now', false]] as const)('"%s" to "our call got cut off": are you not interested, asked: %s', (text, asks) => scene(TUE, async (s) => {
      const p = await s.asked({});
      // the kind of that message comes with 0270; here as it will be
      await s.w.db.query(`do $do$ declare d text; begin
        select pg_get_functiondef(f.oid) into d from pg_proc f join pg_namespace n on n.oid = f.pronamespace where n.nspname = 'screening_v2' and f.proname = 'whatsapp_natural_kind';
        if position('call_cut_off' in d) = 0 then
execute regexp_replace(d, 'case[[:space:]]+when', 'case when p_code = ''call_cut_off'' then ''call'' when');
        end if; end $do$`);
      await s.w.db.query(`update screening_v2.whatsapp_messages set reply_code = 'call_cut_off', purpose = 'reply', variant = null where id = (
        select m.id from screening_v2.whatsapp_messages m where m.engagement_id = $1 order by m.created_at desc, m.id desc limit 1)`, [p.eng]);
      const out = await say(s, p, text);
      expect(out.some((o) => CONFIRM_NO.test(o.text))).toBe(asks);
      if (asks) expect((await s.call(p)).rings).toBe(false);
    })());
  });

  describe('an answer first, the time buttons when they ask', () => {
    const FIT = 'I have 9 years experience and 60 days notice, is that a problem?';
    // everyday times on, as with real candidates
    const times = async (s: Scene) => { await s.w.db.query(`update screening_v2.whatsapp_control set natural_times_on = true where control_key = 'default'`); };
    const once = (first: { action: string; reply: string }, then: { action: string; reply: string }) => {
      let n = 0;
      return () => { n += 1; return n === 1 ? first : then; };
    };
    it('a question about their fit: answered, no list, also when the model reaches for the times', scene(TUE, async (s) => {
      await times(s);
      const p = await s.asked({});
      s.model(once({ action: 'schedule', reply: '' }, { action: 'reply', reply: "That's no problem. The role asks for two to five years of experience." }));
      const out = await say(s, p, FIT);
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toBe(T.LIST);
      expect(last(out).text).not.toMatch(/no problem/i);
      expect(s.turns.at(-1)!.user.actions).not.toContain('schedule');
    }));
    it('"not before this is clear": no times until they ask for one', scene(TUE, async (s) => {
      await times(s);
      const p = await s.asked({});
      s.model({ action: 'reply', reply: 'Which part shall I explain?' });
      await say(s, p, "I don't want to book before this is clear");
      expect(s.turns.at(-1)!.user.actions).not.toContain('schedule');
      s.advance(60);
      await say(s, p, 'is the office in Pune?');
      expect(s.turns.at(-1)!.user.actions).not.toContain('schedule');
      s.advance(60);
      s.model({ action: 'schedule', reply: '' });
      const out = await say(s, p, 'ok thanks, then let us schedule the call');
      expect(last(out).text).toBe(T.LIST);
    }));
    it('a cancel in words only the model understands: cancelled all the same', scene(TUE, async (s) => {
      await times(s);
      const p = await s.asked({});
      await book(s, p, 'today 5 pm');
      s.model({ action: 'cancel_call', reply: '' });
      const out = await say(s, p, 'something came up at home so that phone slot will not happen, scrap it');
      expect(last(out).text).toMatch(CANCELLED);
      expect(await s.booking(p)).toBeNull();
      expect(await s.ringsBefore(p, DAY_END)).toBeNull();
    }));
    it('a withdrawal beside another waiting message is not lost, whatever the model says', scene(TUE, async (s) => {
      const p = await s.asked({});
      s.model({ action: 'reply', reply: 'Thanks for letting me know.' });
      s.advance(20);
      await s.says(p, 'Hello, one thing');
      s.advance(1);
      const out = [...await (async () => { await s.says(p, 'I must withdraw my application, unless the salary is better'); return s.wait(12); })()];
      expect(out.some((o) => CONFIRM_NO.test(o.text))).toBe(true);
      expect((await s.call(p)).rings).toBe(false);
    }));
  });
});
