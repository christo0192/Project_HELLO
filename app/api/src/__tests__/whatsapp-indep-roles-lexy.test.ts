/**
 * Independent conversations, natural chat on (M066 release A): two applications on one number, both bots on one
 * number, and Lexy alone. Written from rulings.md and design.md before the builder's tests were opened.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as T from './support/whatsapp-indep-says.js';
import { PGLITE_DIR, World, type Person, type Scene, type Shown } from './support/whatsapp-indep-world.js';

const ON = { env: true, db: true };
const TUE = '2026-11-03 15:00';
const words = (out: Shown[]) => out.map((o) => o.text);
const last = (out: Shown[]) => out[out.length - 1]!;

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!PGLITE_DIR)('two roles, two bots and Lexy, natural chat on', () => {
  let w: World;
  beforeAll(async () => { w = await World.open(); }, 900_000);
  afterAll(async () => { await w?.close(); });
  const scene = (start: string, run: (s: Scene) => Promise<void>) => async () => { await w.scene(ON, start, run); };
  const say = async (s: Scene, p: Person, text: string, wait = 12): Promise<Shown[]> => { s.advance(20); await s.says(p, text); return s.wait(wait); };

  describe('two open applications with Christy', () => {
    const two = async (s: Scene, lanes: ['warm' | 'cold', 'warm' | 'cold'] = ['warm', 'warm']) => {
      const a = await s.asked({ title: 'Sales Advisor', lane: lanes[0] });
      const b = await s.asked({ title: 'Account Manager', lane: lanes[1], same: a });
      s.advance(600);
      return { a, b };
    };
    const ROLE = /^You have more than one application with us\. Which one is this about\?\n1\. .+\n2\. .+$/;

    it('"is it remote?": which one, once; the tap answers it for that role; the next question too (walk 17)', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      s.model({ action: 'reply', reply: 'It is a full-time role.' });
      const ask = await say(s, a, 'is it full time?');
      expect(ask).toHaveLength(1);
      expect(last(ask).text).toMatch(ROLE);
      expect(last(ask).buttons).toHaveLength(2);
      expect(last(ask).text).toContain('Sales Advisor');
      expect(last(ask).text).toContain('Account Manager');
      expect(s.turns).toHaveLength(0);
      const pick = last(ask).buttons.find((x) => x.includes('Sales'))!;
      s.advance(5);
      await s.taps(a, last(ask), pick);
      expect(words(await s.wait())).toEqual(['It is a full-time role.']);
      expect(s.turns.at(-1)!.raw).toContain('Sales Advisor');
      expect(s.turns.at(-1)!.unanswered).toEqual(['is it full time?']);
      const next = await say(s, a, 'and what are the hours?');
      expect(next).toHaveLength(1);
      expect(last(next).text).not.toMatch(ROLE);
      expect(s.turns.at(-1)!.raw).toContain('Sales Advisor');
      expect(await s.waiting(a)).toBe(0);
      expect(await s.waiting(b)).toBe(0);
    }));
    it('typing "2" picks the second', scene(TUE, async (s) => {
      const { a } = await two(s);
      const ask = await say(s, a, 'is it full time?');
      const second = last(ask).text.split('\n')[2]!.slice(3);
      s.model({ action: 'reply', reply: 'It is a full-time role.' });
      expect(words(await say(s, a, '2'))).toEqual(['It is a full-time role.']);
      expect(s.turns.at(-1)!.raw).toContain(second);
    }));
    it.fails('"tomorrow 5 pm": which one; the tap asks that time for that role; "yes" books only that one (the time is lost: "Shall I call you now?" goes instead)', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      const ask = await say(s, a, 'tomorrow 5 pm');
      expect(last(ask).text).toMatch(ROLE);
      expect([await s.booking(a), await s.booking(b)]).toEqual([null, null]);
      await s.taps(a, last(ask), last(ask).buttons.find((x) => x.includes('Sales'))!);
      const out = await s.wait();
      expect(words(out)).toEqual([T.ASK('Thu 5 Nov', '5 PM')]);
      expect(words(await say(s, a, 'yes'))).toEqual([T.BOOKED('Thu 5 Nov', '5 PM')]);
      expect(await s.booking(a)).toBe('2026-11-05 17:00');
      expect(await s.booking(b)).toBeNull();
    }));
    it('"yes" to the newest question is for the application that asked it', scene(TUE, async (s) => {
      const { a, b } = await two(s, ['cold', 'cold']);
      const out = await say(s, a, 'yes');
      expect(out).toHaveLength(1);
      expect((await s.call(b)).gate).toBe('ok');
      expect((await s.call(a)).rings).toBe(false);
    }));
    it('"no" to the newest question closes only that one', scene(TUE, async (s) => {
      const { a, b } = await two(s, ['cold', 'cold']);
      expect(words(await say(s, a, 'no'))).toEqual([T.NOT_INTERESTED]);
      expect((await s.thread(b)).answer).toBe('no');
      expect((await s.thread(a)).answer ?? null).toBeNull();
    }));
    it('"yes" while "which one?" is open: the question again, nothing booked or called', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, 'is it full time?');
      const out = await say(s, a, 'yes');
      expect(out).toHaveLength(1);
      expect(last(out).text).toMatch(ROLE);
      expect((await s.call(a)).list).not.toBe('tap');
      expect((await s.call(b)).list).not.toBe('tap');
    }));
    it.fails('ignores "which one?" and asks something else: answered, not asked in a loop (N29: v_acting is null, it asks for ever)', scene(TUE, async (s) => {
      const { a } = await two(s);
      await say(s, a, 'is it full time?');
      const out = await say(s, a, 'and where is the office?');
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toMatch(ROLE);
    }));
    it('"stop": no question about the role; the number is stopped for both', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      expect(words(await say(s, a, 'stop'))).toEqual([T.STOPPED]);
      expect(await s.ringsBefore(a, '2026-11-06 21:00')).toBeNull();
      expect(await s.ringsBefore(b, '2026-11-06 21:00')).toBeNull();
    }));
    it('a half-meant stop holds the calls of both applications (N26)', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, 'please stop calling me during office hours');
      expect((await s.call(a)).rings).toBe(false);
      expect((await s.call(b)).rings).toBe(false);
      expect([(await s.call(a)).gate, (await s.call(b)).gate]).not.toContain('ok');
    }));
    it('one screened, one open: a question is about the open one, not asked which (walk 16)', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await s.screened(a);
      const out = await say(s, a, 'what are the hours?');
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toMatch(ROLE);
      expect(s.turns.at(-1)!.raw).toContain('Account Manager');
      expect(b.eng).not.toBe(a.eng);
    }));
    it('both screened: "yes" is T8, no call', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await s.screened(a);
      await s.screened(b);
      expect(words(await say(s, a, 'yes'))).toEqual([T.T8]);
    }));
    it('an old button of the first application acts on the first, whatever was asked since', scene(TUE, async (s) => {
      const a = await s.asked({ title: 'Sales Advisor', lane: 'cold' });
      const first = s.shown().at(-1)!;
      const b = await s.asked({ title: 'Account Manager', lane: 'cold', same: a });
      await s.taps(a, first, 'Not interested');
      expect(words(await s.wait(5))).toEqual([T.NOT_INTERESTED]);
      expect((await s.thread(a)).answer).toBe('no');
      expect((await s.thread(b)).answer ?? null).toBeNull();
    }));
    it('a voice note with two open roles: T10, not "which one?"', scene(TUE, async (s) => {
      const { a } = await two(s);
      await s.sendsMedia(a, 'audio');
      expect(words(await s.wait())).toEqual([T.T10]);
    }));
    it('the choice ends after a day: a new question asks again', scene(TUE, async (s) => {
      const { a } = await two(s);
      const ask = await say(s, a, 'is it full time?');
      await s.taps(a, last(ask), last(ask).buttons[0]!);
      await s.wait();
      s.at('2026-11-05 13:30');
      await s.tick();
      s.fresh();
      expect(last(await say(s, a, 'is there travel?')).text).toMatch(ROLE);
    }));
  });

  describe('Lexy alone', () => {
    for (const t of ['yes', 'ok', 'haan', 'interested']) {
      it(`"${t}" after the invite: the link`, scene(TUE, async (s) => {
        const p = await s.invited();
        s.model({ action: 'link', reply: 'Here is the link.' });
        const out = await say(s, p, t);
        expect(words(out)).toEqual([T.LEXY_LINK]);
      }));
    }
    it('"send me the link": the link', scene(TUE, async (s) => {
      const p = await s.invited();
      s.model({ action: 'link', reply: 'Here is the link.' });
      expect(words(await say(s, p, 'send me the link'))).toEqual(['Here is the link.', T.LEXY_LINK]);
    }));
    it('link sent, then "ok" and a question: one answer, no second link (walk 18)', scene(TUE, async (s) => {
      const p = await s.invited();
      await say(s, p, 'yes');
      let n = 0;
      s.model(async () => { n += 1; if (n === 1) { s.advance(2); await s.says(p, 'is camera needed?'); } return { action: 'reply', reply: 'Please keep your camera on during the interview.' }; });
      const out = await say(s, p, 'ok', 25);
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toContain('/book');
      expect(s.turns.at(-1)!.unanswered).toEqual(['ok', 'is camera needed?']);
    }));
    it('"no": asks; then "yes": not interested, no more messages', scene(TUE, async (s) => {
      const p = await s.invited();
      expect(words(await say(s, p, 'no'))).toEqual([T.LEXY_CONFIRM_NO]);
      expect(words(await say(s, p, 'yes'))).toEqual([T.LEXY_NOT_INTERESTED]);
      s.at('2026-11-06 15:00');
      await s.tick();
      expect(s.fresh()).toEqual([]);
    }));
    it('"no", then "no": the link', scene(TUE, async (s) => {
      const p = await s.invited();
      await say(s, p, 'no');
      expect(words(await say(s, p, 'no'))).toEqual([T.LEXY_LINK]);
    }));
    for (const t of ['ok', 'haan', 'ji', '👍']) {
      it(`"no", then "${t}": asked again, not closed (N6)`, scene(TUE, async (s) => {
        const p = await s.invited();
        await say(s, p, 'no');
        expect(words(await say(s, p, t))).toEqual([T.LEXY_CONFIRM_NO]);
        expect(words(await say(s, p, 'no'))).toEqual([T.LEXY_LINK]);
      }));
    }
    it('"stop": the stop text, silence after', scene(TUE, async (s) => {
      const p = await s.invited();
      expect(words(await say(s, p, 'stop'))).toEqual([T.STOPPED]);
      expect(await say(s, p, 'yes')).toEqual([]);
    }));
    it('a half-meant stop: asks; "yes" stops the number', scene(TUE, async (s) => {
      const p = await s.invited();
      expect(words(await say(s, p, 'please stop sending me messages every day'))).toEqual([T.LEXY_CONFIRM_STOP]);
      expect(words(await say(s, p, 'yes'))).toEqual([T.STOPPED]);
      expect(await s.suppressed(p)).toBe(true);
    }));
    it('a half-meant stop: "ok" asks again, "no" keeps the invite (link)', scene(TUE, async (s) => {
      const p = await s.invited();
      await say(s, p, 'please stop sending me messages every day');
      expect(words(await say(s, p, 'ok'))).toEqual([T.LEXY_CONFIRM_STOP]);
      expect(words(await say(s, p, 'no'))).toEqual([T.LEXY_LINK]);
      expect(await s.suppressed(p)).toBe(false);
    }));
    it('two messages in a row: one answer that saw both, ticks once', scene(TUE, async (s) => {
      const p = await s.invited();
      s.model({ action: 'reply', reply: 'Please keep your camera on during the interview.' });
      s.advance(30);
      await s.says(p, 'hi'); s.advance(2);
      await s.says(p, 'is camera needed?');
      expect((await s.wait()).length).toBe(1);
      expect(s.turns).toHaveLength(1);
      expect(s.turns[0]!.bot).toBe('lexy');
      expect(s.turns[0]!.unanswered).toEqual(['hi', 'is camera needed?']);
      expect(s.ticks()).toHaveLength(1);
    }));
    it('a message during every draft: at most one draft thrown away, none left', scene(TUE, async (s) => {
      const p = await s.invited();
      let n = 0;
      s.model(async () => { n += 1; if (n <= 3) { s.advance(2); await s.says(p, `question ${n + 1} about the camera?`); } return { action: 'reply', reply: `Please keep your camera on, answer ${n}.` }; });
      s.advance(30);
      await s.says(p, 'question 1 about the camera?');
      const out = await s.wait(60);
      expect(out.length).toBeGreaterThanOrEqual(2);
      expect(s.turns.at(-1)!.unanswered.at(-1)).toBe('question 4 about the camera?');
    }));
    it('"stop" during writing: only the stop text', scene(TUE, async (s) => {
      const p = await s.invited();
      s.model(async () => { s.advance(2); await s.says(p, 'stop'); return { action: 'reply', reply: 'Please keep your camera on.' }; });
      expect(words(await say(s, p, 'is camera needed?', 20))).toEqual([T.STOPPED]);
    }));
    it('voice note: T10; file: T11', scene(TUE, async (s) => {
      const p = await s.invited();
      await s.sendsMedia(p, 'audio');
      expect(words(await s.wait())).toEqual([T.T10]);
      s.advance(90);
      await s.sendsMedia(p, 'document');
      expect(words(await s.wait())).toEqual([T.T11]);
    }));
    it('the model fails: T1', scene(TUE, async (s) => {
      const p = await s.invited();
      s.modelFails(5);
      expect(words(await say(s, p, 'is camera needed?', 40))).toEqual([T.T1]);
    }));
  });

  describe('Christy and Lexy on one number', () => {
    // Lexy never writes while Christy is busy with the person, so the overlap comes the other way round: Lexy's
    // invite first, Christy's first message about another application the next morning.
    const both = async (s: Scene, lane: 'warm' | 'cold' = 'cold') => {
      const l = await s.invited({ title: 'Account Manager' });
      const invite = s.shown().at(-1)!;
      const c = await s.asked({ title: 'Sales Advisor', lane, same: l });
      s.advance(300);
      return { c, l, invite, christy: s.shown().at(-1)! };
    };
    /** They ask Lexy something under her invite, so she wrote last. */
    const lexyLast = async (s: Scene, lane: 'warm' | 'cold' = 'cold') => {
      const b = await both(s, lane);
      s.model({ action: 'reply', reply: 'Please keep your camera on during the interview.' });
      s.advance(20);
      await s.says(b.c, 'is camera needed?', { quote: b.invite });
      const out = await s.wait();
      expect(words(out)).toEqual(['Please keep your camera on during the interview.']);
      expect(s.turns.at(-1)!.bot).toBe('lexy');
      return b;
    };
    it('Christy wrote last, "yes" to her cold question: consent for her call, no link from Lexy (N5)', scene(TUE, async (s) => {
      const { c } = await both(s);
      const out = await say(s, c, 'yes');
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toContain('/book');
      expect((await s.call(c)).gate).toBe('ok');
    }));
    it('Christy wrote last, "no": her application closes, Lexy\'s invite stays', scene(TUE, async (s) => {
      const { c, l } = await both(s);
      expect(words(await say(s, c, 'no'))).toEqual([T.NOT_INTERESTED]);
      expect((await s.invite(l)).closed_reason ?? null).toBeNull();
    }));
    it('Lexy wrote last, "yes": never a consent for Christy\'s call (N5)', scene(TUE, async (s) => {
      const { c } = await lexyLast(s);
      const out = await say(s, c, 'yes');
      expect(out).toHaveLength(1);
      expect((await s.call(c)).rings).toBe(false);
      expect((await s.thread(c)).answer ?? null).toBeNull();
    }));
    it('Lexy wrote last, "no": Christy\'s application is not closed by it', scene(TUE, async (s) => {
      const { c } = await lexyLast(s);
      expect(await say(s, c, 'no')).toHaveLength(1);
      expect((await s.thread(c)).answer ?? null).toBeNull();
    }));
    it('Lexy wrote last, then Christy\'s Yes button: Christy\'s consent', scene(TUE, async (s) => {
      const { c, christy } = await lexyLast(s);
      await s.taps(c, christy, 'Yes, call me');
      expect(await s.wait(5)).toHaveLength(1);
      expect((await s.call(c)).gate).toBe('ok');
    }));
    it('"tomorrow 5 pm" under Christy\'s message, "yes": Christy books, Lexy sends no link', scene(TUE, async (s) => {
      const { c, christy } = await both(s, 'warm');
      s.advance(20);
      await s.says(c, 'tomorrow 5 pm', { quote: christy });
      expect(words(await s.wait())).toEqual([T.ASK('Thu 5 Nov', '5 PM')]);
      expect(words(await say(s, c, 'yes'))).toEqual([T.BOOKED('Thu 5 Nov', '5 PM')]);
      expect(await s.booking(c)).toBe('2026-11-05 17:00');
    }));
    it('"stop" stops both, silence after', scene(TUE, async (s) => {
      const { c } = await both(s, 'warm');
      expect(words(await say(s, c, 'stop'))).toEqual([T.STOPPED]);
      expect(await s.ringsBefore(c, '2026-11-07 21:00')).toBeNull();
      expect(await say(s, c, 'ok')).toEqual([]);
    }));
    it('a half-meant stop under Lexy\'s invite holds Christy\'s calls until it is answered (N26)', scene(TUE, async (s) => {
      const { c, invite } = await both(s, 'warm');
      expect((await s.call(c)).gate).not.toBe('wa_confirm');
      s.advance(20);
      await s.says(c, 'please stop sending me messages every day', { quote: invite });
      expect(words(await s.wait())).toEqual([T.LEXY_CONFIRM_STOP]);
      expect(await s.ringsBefore(c, '2026-11-05 21:00')).toBeNull();
    }));
    it('screened by Christy, then invited by Lexy: a question goes to Lexy', scene(TUE, async (s) => {
      const c = await s.asked({ title: 'Sales Advisor' });
      await s.screened(c);
      s.advance(3600);
      await s.invited({ same: c, title: 'Account Manager' });
      s.model({ action: 'reply', reply: 'You can pick a time that suits you.' });
      expect((await say(s, c, 'what do I need for the interview?')).length).toBe(1);
      expect(s.turns.at(-1)!.bot).toBe('lexy');
      expect(await s.ringsBefore(c, '2026-11-05 21:00')).toBeNull();
    }));
  });
});
