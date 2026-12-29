/** More independent conversations, natural chat on (M066 release A): the corners between two rules. Written from
 *  rulings.md (N1 to N38) and design.md before the builder's tests were opened. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as T from './support/whatsapp-indep-says.js';
import { PGLITE_DIR, World, type Person, type Scene, type Shown } from './support/whatsapp-indep-world.js';

const ON = { env: true, db: true };
const TUE = '2026-11-03 15:00';
const CONFIRM_NO = /not interested in this role\?/;
const CONFIRM_STOP = /stop all calls/i;
const ROLE = /^You have more than one application with us/;
const words = (out: Shown[]) => out.map((o) => o.text);
const last = (out: Shown[]) => out[out.length - 1]!;

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!PGLITE_DIR)('corners, natural chat on', () => {
  let w: World;
  beforeAll(async () => { w = await World.open(); }, 900_000);
  afterAll(async () => { await w?.close(); });
  const scene = (start: string, run: (s: Scene) => Promise<void>) => async () => { await w.scene(ON, start, run); };
  const say = async (s: Scene, p: Person, text: string, wait = 12): Promise<Shown[]> => { s.advance(20); await s.says(p, text); return s.wait(wait); };
  const two = async (s: Scene, lane: 'warm' | 'cold' = 'warm') => {
    const a = await s.asked({ title: 'Sales Advisor', lane });
    const b = await s.asked({ title: 'Account Manager', lane, same: a });
    s.advance(600);
    return { a, b };
  };
  const never = async (s: Scene, p: Person, until: string) => expect(await s.ringsBefore(p, until)).toBeNull();

  describe('holds', () => {
    it('cold, said yes, "no", then nobody runs the clean-up for days: still never called', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes');
      await say(s, p, 'no');
      await never(s, p, '2026-11-09 21:00');
    }));
    it('cold, "yes call me now", then "no": the question, and later no "I could not call you" (the call was held by us)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes call me now');
      expect(last(await say(s, p, 'no')).text).toMatch(CONFIRM_NO);
      expect(await s.wait(1200)).toEqual([]);
      await never(s, p, '2026-11-04 21:00');
    }));
    it('cold, said yes, "no", then a question of theirs: answered without a promise, still held', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes');
      await say(s, p, 'no');
      s.model({ action: 'reply', reply: "It is a full-time role. I'll call you shortly." });
      const out = await say(s, p, 'is it full time?');
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toMatch(/call you shortly/);
      expect((await s.call(p)).rings).toBe(false);
    }));
    it('the same, then 48 hours: they wrote after the question, so it is not closed (N32)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes');
      await say(s, p, 'no');
      await say(s, p, 'is it full time?');
      s.at('2026-11-05 15:30');
      await s.tick();
      await never(s, p, '2026-11-05 21:00');
      expect((await s.thread(p)).answer).toBe('yes');
    }));
    it('cold, never said yes, "no" after an answer, 48 hours: only the question ends, not the application (N32)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'is it full time?');
      await say(s, p, 'no');
      s.at('2026-11-05 15:30');
      await s.tick();
      expect((await s.thread(p)).answer ?? null).toBeNull();
      await never(s, p, '2026-11-05 21:00');
    }));
    it('a half-meant stop on one application, then its "no": the other application is called again only when nothing holds it', scene(TUE, async (s) => {
      const { a, b } = await two(s);
      await say(s, a, 'please stop calling me during office hours');
      await never(s, a, '2026-11-04 21:00');
      await never(s, b, '2026-11-04 21:00');
      await say(s, a, 'yes');
      await never(s, a, '2026-11-07 21:00');
      await never(s, b, '2026-11-07 21:00');
    }));
    it('cold and not answered yet, a half-meant stop, "no": T7, still open, no call (N36)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      expect(last(await say(s, p, 'please stop calling me during office hours')).text).toMatch(CONFIRM_STOP);
      const out = await say(s, p, 'no');
      await never(s, p, '2026-11-03 20:59');
      expect(words(out)).toEqual([T.T7]);
    }));
    it('booked, a half-meant stop, "no": what is said about the call is what happens', scene(TUE, async (s) => {
      const p = await s.asked();
      await say(s, p, 'tomorrow 5 pm');
      await say(s, p, 'yes');
      await say(s, p, 'please stop calling me during office hours');
      const out = await say(s, p, 'no');
      expect(out).toHaveLength(1);
      const ring = await s.ringsBefore(p, '2026-11-04 20:59', 15);
      expect(ring).not.toBeNull();
      if ((await s.booking(p)) !== null) expect(ring).toBe('2026-11-04 17:00');
    }));
    it('"Call me tomorrow" tapped, a question, then "ok": tomorrow is said again, no call today', scene(TUE, async (s) => {
      const p = await s.asked();
      await s.taps(p, s.shown()[0]!, 'Call me tomorrow');
      expect(words(await s.wait(5))).toHaveLength(1);
      await say(s, p, 'is it full time?');
      const out = await say(s, p, 'ok');
      expect(out).toHaveLength(1);
      expect(last(out).text).toMatch(/tomorrow/);
      await never(s, p, '2026-11-03 21:00');
    }));
  });

  describe('a yes to something else is no consent', () => {
    it('cold: "Would you like to know about the team?" "yes": the chat answers, no consent, no call', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      s.model({ action: 'reply', reply: 'It is a full-time role. Would you like to know about the team?' });
      await say(s, p, 'is it full time?');
      s.model({ action: 'reply', reply: 'The team has ten people.' });
      expect(words(await say(s, p, 'yes'))).toEqual(['The team has ten people.']);
      expect((await s.thread(p)).answer ?? null).toBeNull();
      await never(s, p, '2026-11-03 21:00');
    }));
    it('cold: a voice note, then "yes": asked, no consent on a guess', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await s.sendsMedia(p, 'audio');
      await s.wait();
      expect(words(await say(s, p, 'yes'))).toEqual([T.T2]);
      await never(s, p, '2026-11-03 21:00');
    }));
    it('the ask never reached them (Meta refused it), then "yes": not booked on a question they did not see', scene(TUE, async (s) => {
      const p = await s.asked();
      s.w.meta.failNext(400, 131047);
      await say(s, p, 'tomorrow 5 pm', 3);
      s.fresh();
      await say(s, p, 'yes', 3);
      expect(await s.booking(p)).toBeNull();
    }));
    it('"1" with no numbered question open: an answer, nothing booked', scene(TUE, async (s) => {
      const p = await s.asked();
      expect(await say(s, p, '1')).toHaveLength(1);
      expect(await s.booking(p)).toBeNull();
    }));
    it('"हाँ" books and "नहीं" gets the list', scene(TUE, async (s) => {
      const p = await s.asked();
      await say(s, p, 'tomorrow 5 pm');
      expect(words(await say(s, p, 'नहीं'))).toEqual([T.LIST]);
      await say(s, p, 'tomorrow 5 pm');
      expect(words(await say(s, p, 'हाँ'))).toEqual([T.BOOKED('Wed 4 Nov', '5 PM')]);
    }));
  });

  describe('a burst with something else in it', () => {
    it('a question, then "Call me now" tapped: the call is on, the question is not lost', scene(TUE, async (s) => {
      const p = await s.asked();
      s.model({ action: 'reply', reply: 'It is a full-time role.' });
      s.advance(20);
      await s.says(p, 'is it full time?');
      s.advance(2);
      await s.taps(p, s.shown()[0]!, 'Call me now');
      const out = words(await s.wait(20));
      expect(out).toContain(T.CALLING);
      expect(out).toContain('It is a full-time role.');
      expect((await s.call(p)).rings).toBe(true);
    }));
    it('twelve short messages in a row: one answer, and the first of them is still seen', scene(TUE, async (s) => {
      const p = await s.asked();
      s.advance(20);
      const all = Array.from({ length: 12 }, (_, i) => `line ${i + 1} of my question`);
      await s.saysTogether(p, all.slice(0, 6));
      s.advance(2);
      await s.saysTogether(p, all.slice(6));
      expect(await s.wait(20)).toHaveLength(1);
      expect(s.turns.at(-1)!.unanswered.at(-1)).toBe('line 12 of my question');
      expect(await s.waiting(p)).toBe(0);
    }));
    it('a question and a voice note: T10 and the answer, both', scene(TUE, async (s) => {
      const p = await s.asked();
      s.model({ action: 'reply', reply: 'It is a full-time role.' });
      s.advance(20);
      await s.says(p, 'is it full time?');
      s.advance(1);
      await s.sendsMedia(p, 'audio');
      expect(words(await s.wait(20)).sort()).toEqual(['It is a full-time role.', T.T10].sort());
    }));
    it('typed "yes" to the cold question while she writes an answer: consent once, and no lost message', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      let n = 0;
      s.model(async () => { n += 1; if (n === 1) { s.advance(2); await s.says(p, 'yes'); } return { action: 'reply', reply: n === 1 ? 'It is a full-time role.' : 'It is a full-time role. Tap Yes, call me and I will call.' }; });
      const out = await say(s, p, 'is it full time?', 30);
      expect(out.length).toBeGreaterThanOrEqual(1);
      expect(s.turns.at(-1)!.unanswered).toContain('yes');
      expect(await s.waiting(p)).toBe(0);
    }));
  });

  describe('two applications, after "which one is this about?"', () => {
    const open = async (s: Scene, lane: 'warm' | 'cold' = 'warm') => {
      const t = await two(s, lane);
      const ask = await say(s, t.a, 'is it full time?');
      expect(last(ask).text).toMatch(ROLE);
      return t;
    };
    it('typing the title chooses it', scene(TUE, async (s) => {
      const { a } = await open(s);
      s.model({ action: 'reply', reply: 'It is a full-time role.' });
      expect(words(await say(s, a, 'sales advisor'))).toEqual(['It is a full-time role.']);
      expect(s.turns.at(-1)!.raw).toContain('Sales Advisor');
    }));
    // 0271: they limit it to one job themselves, so that one closes; with no other open application it stays the STOP question
    it('"please stop calling me about the sales advisor role": that one closes, the other one stays', scene(TUE, async (s) => {
      const { a, b } = await open(s);
      const out = await say(s, a, 'please stop calling me about the sales advisor role');
      expect(last(out).text).not.toMatch(CONFIRM_STOP);
      const titles = await Promise.all([a, b].map((p) => s.w.db.query<{ closed_reason: string | null; opted_out_at: string | null }>('select closed_reason, opted_out_at from screening_v2.whatsapp_threads where application_link_id = $1', [p.link])));
      expect(titles.flatMap((r) => r.rows).map((r) => [r.closed_reason !== null, r.opted_out_at]).sort()).toEqual([[false, null], [true, null]]);
    }));
    it('"what is the salary for the sales advisor role": the words are not lost (N28)', scene(TUE, async (s) => {
      const { a } = await open(s);
      await say(s, a, 'what is the pay for the sales advisor role');
      expect(s.turns.at(-1)?.raw ?? '').toContain('what is the pay for the sales advisor role');
    }));
    it('"stop": both stopped at once', scene(TUE, async (s) => {
      const { a, b } = await open(s);
      expect(words(await say(s, a, 'stop'))).toEqual([T.STOPPED]);
      await never(s, a, '2026-11-07 21:00');
      await never(s, b, '2026-11-07 21:00');
    }));
    it('cold and cold: "no" there closes neither by a guess', scene(TUE, async (s) => {
      const { a, b } = await open(s, 'cold');
      expect(await say(s, a, 'no')).toHaveLength(1);
      expect([(await s.thread(a)).answer ?? null, (await s.thread(b)).answer ?? null]).toEqual([null, null]);
    }));
    it('a tap on the role question of the day before still chooses the right application', scene(TUE, async (s) => {
      const { a } = await two(s);
      const ask = last(await say(s, a, 'is it full time?'));
      s.at('2026-11-05 10:00');
      await s.tick();
      s.fresh();
      await s.taps(a, ask, ask.buttons.find((x) => x.includes('Sales'))!);
      await s.wait();
      expect(await s.booking(a)).toBeNull();
      expect((await s.thread(a)).role_until ?? null).not.toBeNull();
    }));
  });

  describe('a colleague holds the chat, or the bot is paused', () => {
    it('a TA wrote, they answer "ok": no bot reply, the team sees it', scene(TUE, async (s) => {
      const p = await s.asked();
      await say(s, p, 'is it full time?');
      await s.staffWrites(p, 'Hi, can you share your notice period?');
      await s.w.db.query(`update screening_v2.whatsapp_threads set staff_quiet_until = $2 where application_link_id = $1`, [p.link, new Date(s.now.getTime() + 3_600_000).toISOString()]);
      s.fresh();
      expect(await say(s, p, 'ok')).toEqual([]);
      expect(await s.flagged(p)).toBe(true);
    }));
    it('paused: a question and a voice note get no reply and stay for the team', scene(TUE, async (s) => {
      const p = await s.asked();
      await s.w.db.query(`update screening_v2.whatsapp_control set paused_at = $1, pause_reason = 'manual'`, [s.now.toISOString()]);
      expect(await say(s, p, 'is it full time?')).toEqual([]);
      await s.sendsMedia(p, 'audio');
      expect(await s.wait()).toEqual([]);
      expect(await s.flagged(p)).toBe(true);
    }));
  });
});
