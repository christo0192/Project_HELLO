/**
 * Independent conversations with Christy, natural chat on (M066 release A). Written from rulings.md and design.md,
 * before the builder's tests were opened. Webhook in; message, database and dialler's gate out.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as T from './support/whatsapp-indep-says.js';
import { PGLITE_DIR, World, type Person, type Scene, type Shown } from './support/whatsapp-indep-world.js';

const ON = { env: true, db: true };
const TUE = '2026-11-03 15:00';
const CONFIRM_NO = /not interested in this role\?/;
const CONFIRM_STOP = /stop all calls/i;
const words = (out: Shown[]) => out.map((o) => o.text);
const last = (out: Shown[]) => out[out.length - 1]!;

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!PGLITE_DIR)('Christy, natural chat on, as candidates type', () => {
  let w: World;
  beforeAll(async () => { w = await World.open(); }, 900_000);
  afterAll(async () => { await w?.close(); });
  const scene = (start: string, run: (s: Scene) => Promise<void>) => async () => { await w.scene(ON, start, run); };

  /** A warm person with the plain notice (no Call me now button), the feature itself on. */
  const plain = async (s: Scene): Promise<Person> => {
    await s.setTap(false);
    const p = await s.asked();
    await s.setTap(true);
    s.advance(240);
    return p;
  };
  const say = async (s: Scene, p: Person, text: string, wait = 12): Promise<Shown[]> => {
    s.advance(20);
    await s.says(p, text);
    return s.wait(wait);
  };
  /** The automatic call of today is still on. */
  const stillCalled = async (s: Scene, p: Person) => {
    const day = new Date(s.now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    expect(await s.ringsBefore(p, `${day} 20:59`)).not.toBeNull();
  };
  /** Never rings from now until the evening of `until`. */
  const neverRings = async (s: Scene, p: Person, until = '2026-11-06 21:30') => expect(await s.ringsBefore(p, until)).toBeNull();

  describe('warm, plain notice', () => {
    for (const t of ['ok', 'yes', 'haan ji', 'sure', 'theek hai']) {
      it(`"${t}": T16 once, the call stays planned, a second one gets no answer (N10, N19)`, scene(TUE, async (s) => {
        const p = await plain(s);
        expect(words(await say(s, p, t))).toEqual([T.T16]);
        expect((await s.thread(p)).closed_reason ?? null).toBeNull();
        expect(words(await say(s, p, t))).toEqual([]);
        expect(await s.ringsBefore(p, '2026-11-03 20:59')).not.toBeNull();
      }));
    }
    for (const t of ['no', 'nahi', 'no thanks']) {
      it(`"${t}": asks if not interested and holds the call`, scene(TUE, async (s) => {
        const p = await plain(s);
        const out = await say(s, p, t);
        expect(out).toHaveLength(1);
        expect(last(out).text).toMatch(CONFIRM_NO);
        expect((await s.call(p)).rings).toBe(false);
        expect((await s.thread(p)).opted_out_at ?? null).toBeNull();
      }));
    }
    it('"no" and the question left unanswered: the automatic call does not ring over it (N45)', scene(TUE, async (s) => {
      const p = await plain(s);
      await say(s, p, 'no');
      await neverRings(s, p, '2026-11-03 20:59');
    }));
    it('"no", then "no": T7, still open, the call is on again (N6)', scene(TUE, async (s) => {
      const p = await plain(s);
      await say(s, p, 'no');
      expect(words(await say(s, p, 'no'))).toEqual([T.T7]);
      await stillCalled(s, p);
    }));
    it('"no", then "interested": still interested, not closed (N6)', scene(TUE, async (s) => {
      const p = await plain(s);
      await say(s, p, 'no');
      const out = await say(s, p, 'i am interested');
      expect(out.length).toBe(1);
      expect(last(out).text).not.toBe(T.NOT_INTERESTED);
      await stillCalled(s, p);
    }));
    for (const t of ['yes', 'yes.', 'Yes sir', 'not interested', 'i am not interested']) {
      it(`"no", then "${t}": closed, no call`, scene(TUE, async (s) => {
        const p = await plain(s);
        await say(s, p, 'no');
        expect(words(await say(s, p, t))).toEqual([T.NOT_INTERESTED]);
        await neverRings(s, p);
      }));
    }
    for (const t of ['ok', 'haan', 'ji', '👍', 'theek hai', 'sure']) {
      it(`"no", then "${t}": the same question again with its buttons, not closed, held (N6, N11)`, scene(TUE, async (s) => {
        const p = await plain(s);
        await say(s, p, 'no');
        const out = await say(s, p, t);
        expect(out).toHaveLength(1);
        expect(last(out).text).toMatch(CONFIRM_NO);
        expect(last(out).buttons).toContain('Not interested');
        expect((await s.call(p)).rings).toBe(false);
        // And a clear no after it opens the call again: nothing was closed.
        expect(words(await say(s, p, 'no'))).toEqual([T.T7]);
        await stillCalled(s, p);
      }));
    }
    it('"good morning": one friendly chat answer, nothing booked', scene('2026-11-03 10:00', async (s) => {
      const p = await plain(s);
      s.model({ action: 'reply', reply: 'Good morning! How can I help you?' });
      expect(words(await say(s, p, 'good morning'))).toEqual(['Good morning! How can I help you?']);
      expect(await s.booking(p)).toBeNull();
      await stillCalled(s, p);
    }));
    it('"no" to "anything else I can help with?": T6, still open, still called (N10)', scene(TUE, async (s) => {
      const p = await plain(s);
      s.model({ action: 'reply', reply: 'It is a full-time role. Is there anything else I can help with?' });
      await say(s, p, 'is it full time?');
      expect(words(await say(s, p, 'no'))).toEqual([T.T6]);
      await stillCalled(s, p);
    }));
    it('"no" after an answer with no question: asks, does not close', scene(TUE, async (s) => {
      const p = await plain(s);
      s.model({ action: 'reply', reply: 'It is a full-time role.' });
      await say(s, p, 'is it full time?');
      expect(last(await say(s, p, 'no')).text).toMatch(CONFIRM_NO);
      expect((await s.call(p)).rings).toBe(false);
    }));
    it('"when will you call me?" after a wait: a chat answer, never silence', scene(TUE, async (s) => {
      const p = await plain(s);
      s.model({ action: 'reply', reply: "I'll call you within calling hours, 9 AM to 9 PM." });
      expect((await say(s, p, 'when will you call me?')).length).toBe(1);
    }));
  });

  describe('warm, notice with Call me now', () => {
    // "ok" and its like too: our last words were "Would a quick call now work for you?" (0268).
    for (const t of ['yes', 'haan', 'call me now', 'yes please', 'ok', 'ji', 'theek hai', 'okay']) {
      it(`"${t}": as the button, the phone rings`, scene(TUE, async (s) => {
        const p = await s.asked();
        expect(words(await say(s, p, t))).toEqual([T.CALLING]);
        const c = await s.call(p);
        expect(c).toEqual({ list: 'tap', gate: 'ok', admit: 'ok', rings: true });
        expect(s.dialWakes).toBeGreaterThan(0);
      }));
    }
    it('"ok", then "ok" again: the first one is the yes, the second needs no answer', scene(TUE, async (s) => {
      const p = await s.asked();
      expect(words(await say(s, p, 'ok'))).toEqual([T.CALLING]);
      expect(words(await say(s, p, 'ok'))).toEqual([]);
      expect((await s.call(p)).rings).toBe(true);
    }));
    it('the phone rings only after our reply was sent (0268)', scene(TUE, async (s) => {
      const p = await s.asked();
      await s.says(p, 'ok');
      const before = await s.call(p);
      expect(before.rings).toBe(false);
      expect(words(await s.wait())).toEqual([T.CALLING]);
      expect((await s.call(p)).rings).toBe(true);
    }));
    it('"no": the list of times, not closed; "no" to the list: T17 with the true end (N10)', scene(TUE, async (s) => {
      const p = await s.asked();
      expect(words(await say(s, p, 'no'))).toEqual([T.LIST]);
      expect(await s.booking(p)).toBeNull();
      const out = await say(s, p, 'no');
      const due = await s.ringsBefore(p, '2026-11-03 20:59');
      expect(words(out)).toEqual([due === null ? T.T17 : T.T17_CALL]);
    }));
    it('"yes" at 9:30 PM: the hours text, and no call before 9 AM', scene('2026-11-03 20:20', async (s) => {
      const p = await s.asked();
      s.at('2026-11-03 21:30');
      await s.says(p, 'yes');
      expect(words(await s.wait())).toEqual([T.OUT_OF_HOURS]);
      expect(await s.ringsBefore(p, '2026-11-04 08:59')).toBeNull();
      expect(await s.ringsBefore(p, '2026-11-04 20:00')).not.toBeNull();
    }));
    it('a thumbs up on the notice: asked, never dialled as a tap (N11)', scene(TUE, async (s) => {
      const p = await s.asked();
      const notice = s.shown()[0]!;
      s.advance(30);
      await s.reacts(p, notice, '👍');
      const out = await s.wait();
      expect(out).toHaveLength(1);
      expect(last(out).buttons).toContain('Call me now');
      expect((await s.call(p)).list).not.toBe('tap');
    }));
    it('a thumbs up on the notice and one on the repeat: asked once, not twice, though the repeat has another code (N11, N42)', scene(TUE, async (s) => {
      const p = await s.asked();
      s.advance(30);
      await s.reacts(p, s.shown()[0]!, '👍');
      await s.reacts(p, last(await s.wait()), '👍');
      expect(await s.wait()).toEqual([]);
    }));
    it('a heart or a laugh on the notice: no answer', scene(TUE, async (s) => {
      const p = await s.asked();
      await s.reacts(p, s.shown()[0]!, '❤️');
      expect(await s.wait()).toEqual([]);
    }));
    it('"yes" 3 days late: never "calling you now" from an old notice', scene(TUE, async (s) => {
      const p = await s.asked();
      s.at('2026-11-06 15:00');
      await s.says(p, 'yes');
      const out = await s.wait();
      expect(out).toHaveLength(1);
      expect((await s.call(p)).list).not.toBe('tap');
    }));
  });

  describe('a time was asked: "Shall I call you on Wed 4 Nov at 5 PM?"', () => {
    const asked = async (s: Scene): Promise<{ p: Person; ask: Shown }> => {
      const p = await s.asked();
      const out = await say(s, p, 'tomorrow 5 pm');
      expect(words(out)).toEqual([T.ASK('Wed 4 Nov', '5 PM')]);
      return { p, ask: last(out) };
    };
    const BOOKED = T.BOOKED('Wed 4 Nov', '5 PM');
    for (const t of ['yes', 'Yes.', 'haan call then', 'ok done', 'ok', 'ji haan', 'yes please', 'theek hai', 'ok sir', 'haan theek hai', 'yes 👍', 'sure sir']) {
      it(`"${t}" books it, and only then the phone rings`, scene(TUE, async (s) => {
        const { p } = await asked(s);
        expect(words(await say(s, p, t))).toEqual([BOOKED]);
        expect(await s.booking(p)).toBe('2026-11-04 17:00');
        expect(await s.ringsBefore(p, '2026-11-04 16:59')).toBeNull();
        s.at('2026-11-04 17:01');
        expect(await s.call(p)).toEqual({ list: 'book', gate: 'ok', admit: 'ok', rings: true });
      }));
    }
    for (const t of ['hanji', 'bilkul', 'done', 'fine', 'yes that works']) {
      it(`"${t}" books it (N43)`, scene(TUE, async (s) => {
        const { p } = await asked(s);
        await say(s, p, t);
        expect(await s.booking(p)).toBe('2026-11-04 17:00');
      }));
    }
    it('an unread yes ("haan bilkul") and a model that says "I will call you then": no promise without a booking', scene(TUE, async (s) => {
      const { p } = await asked(s);
      s.model({ action: 'reply', reply: "Great, I'll call you tomorrow at 5 PM." });
      const out = await say(s, p, 'haan bilkul');
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toMatch(/call you tomorrow at 5/);
      expect(await s.booking(p)).toBeNull();
    }));
    it('an unread yes ("haan bilkul") that the model reads as yes: the ask goes again, never only "Great." (N44)', scene(TUE, async (s) => {
      const { p } = await asked(s);
      s.model({ action: 'yes', reply: 'Great.' });
      const out = await say(s, p, 'haan bilkul');
      expect(out).toHaveLength(1);
      expect(last(out).buttons.length).toBeGreaterThan(0);
    }));
    for (const t of ['yes?', 'ok but later', 'yes but after 6', 'not now', 'yes or no', 'why?', '👍', 'maybe', 'haan lekin abhi nahi', 'yes what is the salary']) {
      it(`"${t}" books nothing and is not left without an answer`, scene(TUE, async (s) => {
        const { p } = await asked(s);
        expect((await say(s, p, t)).length).toBe(1);
        expect(await s.booking(p)).toBeNull();
      }));
    }
    it('"no": the list of times, nothing booked, not closed', scene(TUE, async (s) => {
      const { p } = await asked(s);
      expect(words(await say(s, p, 'no'))).toEqual([T.LIST]);
      expect(await s.booking(p)).toBeNull();
      expect((await s.thread(p)).answer_choice ?? null).not.toBe('no');
    }));
    it('"no, tomorrow 6 pm": not booked at 5, not closed; the list or the ask for 6 PM', scene(TUE, async (s) => {
      const { p } = await asked(s);
      s.model({ action: 'schedule', reply: 'Sure.' });
      const out = await say(s, p, 'no, tomorrow 6 pm');
      expect(out).toHaveLength(1);
      expect([T.LIST, T.ASK('Wed 4 Nov', '6 PM')]).toContain(last(out).text);
      expect(await s.booking(p)).toBeNull();
      expect(words(await say(s, p, 'tomorrow 6 pm'))).toEqual([T.ASK('Wed 4 Nov', '6 PM')]);
      expect(words(await say(s, p, 'yes'))).toEqual([T.BOOKED('Wed 4 Nov', '6 PM')]);
      expect(await s.booking(p)).toBe('2026-11-04 18:00');
    }));
    it('a thumbs up asks once more and never books (N11)', scene(TUE, async (s) => {
      const { p, ask } = await asked(s);
      s.advance(10);
      await s.reacts(p, ask, '👍🏽');
      const out = await s.wait();
      expect(out).toHaveLength(1);
      expect(last(out).buttons).toContain('Yes, call then');
      expect(await s.booking(p)).toBeNull();
      await s.reacts(p, last(out), '👍');
      expect(await s.wait()).toEqual([]);
      expect(await s.booking(p)).toBeNull();
      // A typed yes after it still books.
      expect(words(await say(s, p, 'yes'))).toEqual([BOOKED]);
    }));
    it('a question in between, then "yes": the same ask again, then "yes" books (N5)', scene(TUE, async (s) => {
      const { p } = await asked(s);
      await say(s, p, 'where is the office?');
      expect(words(await say(s, p, 'yes'))).toEqual([T.ASK('Wed 4 Nov', '5 PM')]);
      expect(await s.booking(p)).toBeNull();
      expect(words(await say(s, p, 'yes'))).toEqual([BOOKED]);
    }));
    it('"yes" and two seconds later "but after 6": never silent, and what she says is what is booked', scene(TUE, async (s) => {
      const { p } = await asked(s);
      s.advance(20);
      await s.says(p, 'yes');
      s.advance(2);
      await s.says(p, 'but after 6');
      const out = await s.wait(15);
      expect(out.length).toBe(2);
      expect(out[0]!.text).toBe(BOOKED);
      expect(await s.booking(p)).toBe('2026-11-04 17:00');
    }));
    it('answered after the time has passed: "no longer free" with the list, nothing booked', scene(TUE, async (s) => {
      const p = await s.asked();
      expect(words(await say(s, p, 'today 5 pm'))).toEqual([T.ASK('Tue 3 Nov', '5 PM')]);
      s.at('2026-11-03 17:40');
      await s.says(p, 'yes');
      expect(words(await s.wait())).toEqual([T.LIST_GONE]);
      expect(await s.booking(p)).toBeNull();
    }));
    it('"yes" four days later: never that old time, never silence (walk 20)', scene(TUE, async (s) => {
      const { p } = await asked(s);
      s.at('2026-11-07 11:00');
      await s.says(p, 'yes');
      const out = await s.wait();
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toMatch(/Done\./);
      expect(await s.booking(p)).toBeNull();
    }));
    it('the old "Yes, call then" button after a newer ask: what is said is what is booked', scene(TUE, async (s) => {
      const { p, ask } = await asked(s);
      await say(s, p, 'tomorrow 11 am');
      await s.taps(p, ask, 'Yes, call then');
      expect(words(await s.wait(5))).toEqual([BOOKED]);
      expect(await s.booking(p)).toBe('2026-11-04 17:00');
      // "ok" after her own confirmation: quiet (N19), and the older 11 AM ask is not taken.
      expect(await say(s, p, 'ok')).toEqual([]);
      expect(await s.booking(p)).toBe('2026-11-04 17:00');
    }));
    it('"ok" typed before the ask reached them, delivered after it: not an answer to it', scene(TUE, async (s) => {
      const { p } = await asked(s);
      await s.says(p, 'ok', { at: new Date(s.now.getTime() - 60_000) });
      await s.wait();
      expect(await s.booking(p)).toBeNull();
    }));
    it('the phone was off: "no" typed yesterday to an older question, delivered today, closes nothing', scene(TUE, async (s) => {
      const { p } = await asked(s);
      s.at('2026-11-04 10:00');
      await s.says(p, 'no', { at: new Date(s.now.getTime() - 20 * 3_600_000) });
      await s.wait();
      expect((await s.thread(p)).answer ?? null).toBeNull();
      expect((await s.thread(p)).closed_reason ?? null).toBeNull();
    }));
    it('Meta delivers the same "yes" twice: booked once, said once', scene(TUE, async (s) => {
      const { p } = await asked(s);
      s.advance(20);
      await s.says(p, 'yes');
      await s.again(p);
      expect(words(await s.wait())).toEqual([BOOKED]);
    }));
    it('"tomorrow 5 pm" and "yes" in one delivery, before any ask was seen: not booked on a yes to nothing', scene(TUE, async (s) => {
      const p = await s.asked();
      s.advance(30);
      await s.saysTogether(p, ['tomorrow 5 pm', 'yes']);
      const out = await s.wait();
      expect(out.length).toBeGreaterThanOrEqual(1);
      expect(out.length).toBeLessThanOrEqual(2);
      expect(await s.booking(p)).toBeNull();
    }));
    it('booked: "ok thanks" and "yes" are quiet, the booking stays', scene(TUE, async (s) => {
      const { p } = await asked(s);
      await say(s, p, 'yes');
      expect(await say(s, p, 'ok')).toEqual([]);
      expect(await say(s, p, 'yes')).toEqual([]);
      expect(await s.booking(p)).toBe('2026-11-04 17:00');
    }));
    it('booked, then "no": asks, the booked call is held; "no": the booking stands and rings', scene(TUE, async (s) => {
      const { p } = await asked(s);
      await say(s, p, 'yes');
      expect(last(await say(s, p, 'no')).text).toMatch(CONFIRM_NO);
      expect((await s.call(p, new Date(Date.parse('2026-11-04T17:01:00+05:30')))).rings).toBe(false);
      const out = await say(s, p, 'no');
      expect(out).toHaveLength(1);
      expect(await s.booking(p)).toBe('2026-11-04 17:00');
      s.at('2026-11-04 17:01');
      expect((await s.call(p)).rings).toBe(true);
    }));
    it('booked, then "no", then "yes": closed, the booking is gone, never rings', scene(TUE, async (s) => {
      const { p } = await asked(s);
      await say(s, p, 'yes');
      await say(s, p, 'no');
      expect(words(await say(s, p, 'yes'))).toEqual([T.NOT_INTERESTED]);
      expect(await s.booking(p)).toBeNull();
      await neverRings(s, p);
    }));
    it('a TA wrote after the ask: "yes" is not taken for the old ask (N5)', scene(TUE, async (s) => {
      const { p } = await asked(s);
      await s.staffWrites(p, 'Hi, do you have a notice period?');
      s.fresh();
      await say(s, p, 'yes');
      expect(await s.booking(p)).toBeNull();
    }));
  });

  describe('cold, asked "Can I call you for a short chat about it?"', () => {
    for (const t of ['yes', 'ok', 'haan', 'ji', 'sure', 'yes call me', 'interested']) {
      it(`"${t}" is consent and the phone may ring`, scene(TUE, async (s) => {
        const p = await s.asked({ lane: 'cold' });
        expect((await s.call(p)).rings).toBe(false);
        const out = await say(s, p, t);
        expect(out).toHaveLength(1);
        expect([T.YES_IN_HOURS, T.CALLING]).toContain(last(out).text);
        expect((await s.call(p)).gate).toBe('ok');
      }));
    }
    for (const t of ['no', 'nahi', 'not interested', 'no thanks']) {
      it(`"${t}" closes it, never rings`, scene(TUE, async (s) => {
        const p = await s.asked({ lane: 'cold' });
        expect(words(await say(s, p, t))).toEqual([T.NOT_INTERESTED]);
        await neverRings(s, p);
      }));
    }
    it('a thumbs up is no consent: the question once more with both buttons (N11)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      const out = await say(s, p, '👍');
      expect(out).toHaveLength(1);
      expect(last(out).buttons).toEqual(['Yes, call me', 'Not interested']);
      await neverRings(s, p, '2026-11-03 20:59');
    }));
    it('"what is the job?", then "ok": T2, no call; then "ok": consent (walk 11)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      s.model({ action: 'reply', reply: 'It is a full-time sales role.' });
      await say(s, p, 'what is the job?');
      const out = await say(s, p, 'ok');
      expect(words(out)).toEqual([T.T2]);
      expect(last(out).buttons).toEqual(['Yes, call me', 'Not interested']);
      expect((await s.call(p)).rings).toBe(false);
      await say(s, p, 'ok');
      expect((await s.call(p)).gate).toBe('ok');
    }));
    it('"what is the job?", then "no": asks first, does not close at once', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      s.model({ action: 'reply', reply: 'It is a full-time sales role.' });
      await say(s, p, 'what is the job?');
      expect(last(await say(s, p, 'no')).text).toMatch(CONFIRM_NO);
      expect((await s.call(p)).rings).toBe(false);
      // "no" = still interested. For a cold lead that is no consent yet: T2, no call.
      expect(words(await say(s, p, 'no'))).toEqual([T.T2]);
      expect((await s.call(p)).rings).toBe(false);
      await say(s, p, 'yes');
      expect((await s.call(p)).gate).toBe('ok');
    }));
    it('"anything else I can help with?" "no": T6, stays open, no call (walk 12)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      s.model({ action: 'reply', reply: 'It is a full-time role. Is there anything else I can help with?' });
      await say(s, p, 'full time?');
      expect(words(await say(s, p, 'no'))).toEqual([T.T6]);
      expect((await s.call(p)).rings).toBe(false);
      expect((await s.thread(p)).closed_reason ?? null).toBeNull();
    }));
    it('said yes, then "no": every call held; "no" again: on; never closed (N25)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes');
      expect(last(await say(s, p, 'no')).text).toMatch(CONFIRM_NO);
      expect((await s.call(p)).gate).toBe('wa_confirm');
      expect((await s.call(p)).rings).toBe(false);
      const out = await say(s, p, 'no');
      expect(out).toHaveLength(1);
      expect((await s.call(p)).gate).toBe('ok');
    }));
    it('said yes, then "no", then nothing: held for 48 hours, then closed for good (N25)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes');
      await say(s, p, 'no');
      expect(await s.ringsBefore(p, '2026-11-05 14:00')).toBeNull();
      s.at('2026-11-05 15:30');
      await s.tick();
      await s.tick();
      await neverRings(s, p, '2026-11-09 21:00');
    }));
    it('said yes, "ok" after her confirmation: quiet, still called (N19)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes');
      expect(await say(s, p, 'ok')).toEqual([]);
      expect((await s.call(p)).gate).toBe('ok');
    }));
    it('"yes" four days late: an answer, and no call without a word about it', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      s.at('2026-11-07 11:00');
      await s.tick();
      s.fresh();
      await s.says(p, 'yes');
      const out = await s.wait();
      expect(out).toHaveLength(1);
      expect(last(out).text).not.toContain(T.UNTRUE);
    }));
    it('tapped Not interested, then types "sorry yes i am interested"', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await s.taps(p, s.shown().at(-1)!, 'Not interested');
      expect(words(await s.wait(5))).toEqual([T.NOT_INTERESTED]);
      expect((await say(s, p, 'sorry yes i am interested')).length).toBe(1);
      expect((await s.call(p)).rings).toBe(false);
    }));
  });

  describe('stop', () => {
    for (const lane of ['warm', 'cold'] as const) {
      it(`"stop" (${lane}): one text, whole number, never rings, silence after`, scene(TUE, async (s) => {
        const p = await s.asked({ lane });
        expect(words(await say(s, p, 'stop'))).toEqual([T.STOPPED]);
        expect(await s.suppressed(p)).toBe(true);
        await neverRings(s, p);
        expect(await say(s, p, 'ok')).toEqual([]);
        expect(await say(s, p, 'yes')).toEqual([]);
        await neverRings(s, p);
      }));
    }
    const half = async (s: Scene, lane: 'warm' | 'cold' = 'warm') => {
      const p = await s.asked({ lane });
      if (lane === 'cold') await say(s, p, 'yes');
      const out = await say(s, p, 'please stop calling me during office hours');
      expect(out).toHaveLength(1);
      expect(last(out).text).toMatch(CONFIRM_STOP);
      expect((await s.call(p)).rings).toBe(false);
      return p;
    };
    it('half meant, then "yes": full stop for the number (N7)', scene(TUE, async (s) => {
      const p = await half(s);
      expect(words(await say(s, p, 'yes'))).toEqual([T.STOPPED]);
      expect(await s.suppressed(p)).toBe(true);
      await neverRings(s, p);
    }));
    for (const lane of ['warm', 'cold'] as const) {
      it(`half meant (${lane}), then "no": the call is tomorrow, not today (N7)`, scene(TUE, async (s) => {
        const p = await half(s, lane);
        expect(words(await say(s, p, 'no'))).toEqual([T.TOMORROW]);
        expect(await s.suppressed(p)).toBe(false);
        expect(await s.ringsBefore(p, '2026-11-04 08:59')).toBeNull();
        expect(await s.ringsBefore(p, '2026-11-04 20:30')).not.toBeNull();
      }));
    }
    for (const t of ['ok', '👍', 'theek hai']) {
      it(`half meant, then "${t}": asked again, still held, no stop`, scene(TUE, async (s) => {
        const p = await half(s);
        const out = await say(s, p, t);
        expect(out).toHaveLength(1);
        expect(last(out).text).toMatch(CONFIRM_STOP);
        expect(await s.suppressed(p)).toBe(false);
        expect((await s.call(p)).rings).toBe(false);
      }));
    }
    it('half meant, then nothing for days: never rings', scene(TUE, async (s) => {
      const p = await half(s);
      await neverRings(s, p, '2026-11-05 14:00');
      s.at('2026-11-05 16:00');
      await s.tick();
      await neverRings(s, p, '2026-11-08 21:00');
    }));
    it('half meant, then a question: answered, the hold stays', scene(TUE, async (s) => {
      const p = await half(s);
      expect((await say(s, p, 'who gave you my number')).length).toBe(1);
      expect((await s.call(p)).rings).toBe(false);
    }));
  });

  describe('several messages', () => {
    it('three in five seconds: one answer that saw all three, ticks and typing once (walk 2)', scene(TUE, async (s) => {
      const p = await plain(s);
      for (const t of ['hi', 'I applied last week', 'what is the role']) { await s.says(p, t); s.advance(1.6); }
      const before = s.turns.length;
      expect((await s.wait(12)).length).toBe(1);
      expect(s.turns.length - before).toBe(1);
      expect(s.turns.at(-1)!.unanswered).toEqual(['hi', 'I applied last week', 'what is the role']);
      expect(s.ticks()).toHaveLength(1);
      expect(await s.waiting(p)).toBe(0);
    }));
    it('a second question while she types: one answer that saw both (walk 1)', scene(TUE, async (s) => {
      const p = await plain(s);
      let n = 0;
      s.model(async () => {
        n += 1;
        if (n === 1) { s.advance(3); await s.says(p, 'And is it 5 days?'); }
        return { action: 'reply', reply: n === 1 ? 'It is a full-time role.' : 'It is a full-time role, five days a week.' };
      });
      await s.says(p, 'is it full time?');
      const out = await s.wait(25);
      expect(words(out)).toEqual(['It is a full-time role, five days a week.']);
      expect(s.turns.at(-1)!.unanswered).toEqual(['is it full time?', 'And is it 5 days?']);
      expect(await s.waiting(p)).toBe(0);
    }));
    it('they keep typing during every draft: at most one draft is thrown away, none left unanswered (N4)', scene(TUE, async (s) => {
      const p = await plain(s);
      let n = 0;
      s.model(async () => {
        n += 1;
        if (n <= 3) { s.advance(2); await s.says(p, `question number ${n + 1} about the team?`); }
        return { action: 'reply', reply: `Answer ${n} about the team.` };
      });
      await s.says(p, 'question number 1 about the team?');
      const out = await s.wait(60);
      expect(out.length).toBeGreaterThanOrEqual(2);
      expect(s.turns.length - out.length).toBeLessThanOrEqual(2);
      expect(s.turns.at(-1)!.unanswered.at(-1)).toBe('question number 4 about the team?');
      expect(await s.waiting(p)).toBe(0);
    }));
    it('a slow typist: no more than about ten seconds of waiting from the first message', scene(TUE, async (s) => {
      const p = await plain(s);
      let sent: Shown[] = [];
      for (let i = 0; i < 8; i += 1) {
        await s.says(p, `part ${i} of my message`);
        s.advance(3);
        await s.tick();
        sent = [...sent, ...s.fresh()];
      }
      expect(sent.length).toBeGreaterThanOrEqual(1);
      await s.wait(15);
      expect(await s.waiting(p)).toBe(0);
    }));
    it('"stop" while she types: only the stop text, never the draft', scene(TUE, async (s) => {
      const p = await plain(s);
      s.model(async () => { s.advance(2); await s.says(p, 'STOP'); return { action: 'reply', reply: 'It is a full-time role.' }; });
      await s.says(p, 'is it full time?');
      expect(words(await s.wait(20))).toEqual([T.STOPPED]);
      await neverRings(s, p);
    }));
    it('Not interested tapped while she types: only that text (N12 m3)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      const first = s.shown().at(-1)!;
      s.model(async () => { s.advance(2); await s.taps(p, first, 'Not interested'); return { action: 'reply', reply: 'It is a full-time role.' }; });
      await s.says(p, 'is it full time?');
      expect(words(await s.wait(20))).toEqual([T.NOT_INTERESTED]);
      await neverRings(s, p);
    }));
    it('a question and right after it "yes" to an open time: it does not act alone; both are seen (N12 m4)', scene(TUE, async (s) => {
      const p = await s.asked();
      await say(s, p, 'tomorrow 5 pm');
      s.advance(20);
      await s.says(p, 'is it full time?');
      s.advance(1.5);
      await s.says(p, 'yes');
      const out = await s.wait(15);
      expect(out.length).toBeGreaterThanOrEqual(1);
      expect(s.turns.at(-1)!.unanswered).toEqual(['is it full time?', 'yes']);
      expect(await s.booking(p)).toBeNull();
    }));
    it('the model fails: the new honest line, never "I can only read the buttons" (T1)', scene(TUE, async (s) => {
      const p = await plain(s);
      s.modelFails(5);
      const out = await say(s, p, 'is it full time?', 40);
      expect(words(out)).toEqual([T.T1]);
    }));
    it('the model fails on a cold question: T1b with both buttons', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      s.modelFails(5);
      const out = await say(s, p, 'is it full time?', 40);
      expect(words(out)).toEqual([T.T1b]);
      expect(last(out).buttons).toEqual(['Yes, call me', 'Not interested']);
      expect((await s.call(p)).rings).toBe(false);
    }));
  });

  describe('voice notes, files and the rest', () => {
    it('a voice note: T10, the team sees it, the call stays as it was', scene(TUE, async (s) => {
      const p = await plain(s);
      await s.sendsMedia(p, 'audio');
      expect(words(await s.wait())).toEqual([T.T10]);
      expect(await s.flagged(p)).toBe(true);
      await stillCalled(s, p);
    }));
    it('a voice note and two photos in ten seconds: one line (walk 19), then "?" gets an answer', scene(TUE, async (s) => {
      const p = await plain(s);
      await s.sendsMedia(p, 'audio'); s.advance(4);
      await s.sendsMedia(p, 'image'); s.advance(4);
      await s.sendsMedia(p, 'image');
      expect(words(await s.wait())).toEqual([T.T10]);
      s.advance(30);
      expect((await say(s, p, '?')).length).toBe(1);
    }));
    for (const [type, text] of [['document', T.T11], ['image', T.T11], ['video', T.T11], ['sticker', T.T12], ['location', T.T12], ['contacts', T.T12], ['unsupported', T.T12]] as const) {
      it(`${type}: the true line`, scene(TUE, async (s) => {
        const p = await plain(s);
        await s.sendsMedia(p, type);
        expect(words(await s.wait())).toEqual([text]);
        expect(await s.flagged(p)).toBe(true);
      }));
    }
    it('another voice note two minutes later gets its line too (no longer one a day)', scene(TUE, async (s) => {
      const p = await plain(s);
      await s.sendsMedia(p, 'audio');
      await s.wait();
      s.advance(120);
      await s.sendsMedia(p, 'audio');
      expect(words(await s.wait())).toEqual([T.T10]);
    }));
    it('a voice note as the answer to a time, then "yes": nothing booked on a guess', scene(TUE, async (s) => {
      const p = await s.asked();
      await say(s, p, 'tomorrow 5 pm');
      await s.sendsMedia(p, 'audio');
      expect(words(await s.wait())).toEqual([T.T10]);
      expect(words(await say(s, p, 'yes'))).toEqual([T.ASK('Wed 4 Nov', '5 PM')]);
      expect(await s.booking(p)).toBeNull();
    }));
    it('a cold voice note is no consent', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await s.sendsMedia(p, 'audio');
      expect(words(await s.wait())).toEqual([T.T10]);
      expect((await s.call(p)).rings).toBe(false);
    }));
  });

  describe('the phone is ringing, or the call is over', () => {
    it('while it rings: "ok" is quiet, "hello?" is answered', scene(TUE, async (s) => {
      const p = await plain(s);
      s.advance(1200);
      await s.rings(p);
      expect(await say(s, p, 'ok')).toEqual([]);
      expect((await say(s, p, 'hello who is calling')).length).toBe(1);
    }));
    it('while it rings: "call me now" starts no second call', scene(TUE, async (s) => {
      const p = await s.asked();
      await say(s, p, 'call me now');
      await s.rings(p);
      await say(s, p, 'call me now');
      expect((await s.call(p)).rings).toBe(false);
    }));
    it('while it rings: "stop" is obeyed at once', scene(TUE, async (s) => {
      const p = await plain(s);
      s.advance(1200);
      await s.rings(p);
      expect(words(await say(s, p, 'stop'))).toEqual([T.STOPPED]);
      expect(await s.suppressed(p)).toBe(true);
    }));
    for (const t of ['yes', 'ok', 'call me now', 'tomorrow 5 pm']) {
      it(`after the screening call "${t}": T8, no call, no promise (walk 15)`, scene(TUE, async (s) => {
        const p = await s.asked();
        await s.screened(p);
        s.advance(3600);
        expect(words(await say(s, p, t))).toEqual([T.T8]);
        expect(await s.booking(p)).toBeNull();
        await neverRings(s, p);
      }));
    }
    it('after the screening call "no": the question of N10; the old Call me now button: T8', scene(TUE, async (s) => {
      const p = await s.asked();
      const notice = s.shown()[0]!;
      await s.screened(p);
      s.advance(3600);
      expect(last(await say(s, p, 'no')).text).toMatch(CONFIRM_NO);
      await s.taps(p, notice, 'Call me now');
      expect(words(await s.wait(5))).toEqual([T.T8]);
      await neverRings(s, p);
    }));
    it('after the screening call "when will you call?": the model is told the call is done', scene(TUE, async (s) => {
      const p = await s.asked();
      await s.screened(p);
      s.advance(3600);
      s.model({ action: 'reply', reply: 'Your screening call is done. I do not have any news on the next step.' });
      expect((await say(s, p, 'when will you call me again?')).length).toBe(1);
      expect(s.turns.at(-1)!.state).toMatch(/screening call .* is done/i);
      expect(s.turns.at(-1)!.state).toMatch(/Never say you will call again/);
    }));
    it('cold and done: "yes" is no new consent; "call me" is T8', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes');
      await s.screened(p);
      s.advance(7200);
      await say(s, p, 'yes');
      await neverRings(s, p);
      expect(words(await say(s, p, 'call me'))).toEqual([T.T8]);
      await neverRings(s, p);
    }));
    it('cold and done: "yes" hours after the call gets T8, though her last text is from before the call (N41)', scene(TUE, async (s) => {
      const p = await s.asked({ lane: 'cold' });
      await say(s, p, 'yes');
      await s.screened(p);
      s.advance(7200);
      expect(words(await say(s, p, 'yes'))).toEqual([T.T8]);
    }));
    it('the calls ran out without an answer: "yes" on warm is offered a call, which alone rings nobody; "ok" to it does (0268)', scene(TUE, async (s) => {
      const p = await plain(s);
      await s.screened(p, 'abandoned_no_answer');
      s.advance(3600);
      const out = await say(s, p, 'yes');
      expect(words(out)).toEqual([T.T19]);
      expect(last(out).buttons).toEqual(['Call me now']);
      const round = await s.newRound(p);
      expect(round.eng).not.toBe(p.eng);
      await neverRings(s, p);
      await neverRings(s, round);
      expect(words(await say(s, round, 'ok'))).toEqual([T.CALLING]);
      expect(await s.call(round)).toEqual({ list: 'tap', gate: 'ok', admit: 'ok', rings: true });
      await neverRings(s, p);
    }));
    it('missed a call: "sorry i missed your call, call me again" gets an answer', scene(TUE, async (s) => {
      const p = await plain(s);
      s.advance(1800);
      await s.missedCall(p);
      expect((await say(s, p, 'sorry i missed your call please call me again')).length).toBe(1);
    }));
    it('both calls of today used: "yes" is never answered with a call today (two a day)', scene('2026-11-03 11:00', async (s) => {
      const p = await plain(s);
      s.at('2026-11-03 16:00');
      await s.missedCall(p, 240);
      await s.missedCall(p, 60);
      const out = await say(s, p, 'yes');
      expect(out.length).toBe(1);
      expect(last(out).text).not.toMatch(/shortly|now\. Your phone/);
      await neverRings(s, p, '2026-11-03 21:00');
      // T16 says "within calling hours": true only if a call can still come; today it cannot, so tomorrow must be said (N10).
      expect(last(out).text).toMatch(/tomorrow/);
    }));
  });
});
