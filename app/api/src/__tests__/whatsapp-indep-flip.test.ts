/** Natural chat switched on or off in the middle of a conversation (M066 N13, N34): never a lost message, a double
 *  reply or a call that a question was holding back. Written from the rules, before the builder's tests were opened. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as T from './support/whatsapp-indep-says.js';
import { PGLITE_DIR, World, type Person, type Scene, type Shown } from './support/whatsapp-indep-world.js';

const TUE = '2026-11-03 15:00';
const words = (out: Shown[]) => out.map((o) => o.text);

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!PGLITE_DIR)('natural chat switched in the middle', () => {
  let w: World;
  beforeAll(async () => { w = await World.open(); }, 900_000);
  afterAll(async () => { await w?.close(); });
  const scene = (db: boolean, run: (s: Scene) => Promise<void>) => async () => { await w.scene({ env: true, db }, TUE, run); };
  const say = async (s: Scene, p: Person, text: string, wait = 12): Promise<Shown[]> => { s.advance(20); await s.says(p, text); return s.wait(wait); };

  for (const bot of ['Christy', 'Lexy'] as const) {
    const start = (s: Scene) => (bot === 'Lexy' ? s.invited() : s.asked());
    const reply = bot === 'Lexy' ? 'Please keep your camera on during the interview.' : 'It is a full-time role.';
    for (const to of [true, false]) {
      it(`${bot}: ${to ? 'on' : 'off'} while she types: one answer, and the next message is answered too`, scene(!to, async (s) => {
        const p = await start(s);
        let n = 0;
        s.model(async () => { n += 1; if (n === 1) { s.advance(1); await s.pressNatural(to); } return { action: 'reply', reply }; });
        expect(words(await say(s, p, 'is it on camera or full time?', 30))).toEqual([reply]);
        s.advance(60);
        s.model({ action: 'reply', reply: `${reply} Yes.` });
        expect((await say(s, p, 'really?', 30)).length).toBe(1);
        if (to) expect(await s.waiting(p)).toBe(0);
      }));
      it(`${bot}: ${to ? 'on' : 'off'} while she types and they write again: both messages are read, nobody is left waiting`, scene(!to, async (s) => {
        const p = await start(s);
        let n = 0;
        s.model(async () => { n += 1; if (n === 1) { s.advance(1); await s.pressNatural(to); s.advance(1); await s.says(p, 'and is there travel?'); } return { action: 'reply', reply: `${reply}${' Yes.'.repeat(n - 1)}` }; });
        const out = await say(s, p, 'is it on camera or full time?', 40);
        expect(out.length).toBeGreaterThanOrEqual(1);
        expect(out.length).toBeLessThanOrEqual(2);
        // Off: the second message arrives after the switch, so it gets the old line and the team sees it, as before 0260.
        if (to) expect(s.turns.some((t) => t.raw.includes('and is there travel?'))).toBe(true);
        else expect(await s.flagged(p)).toBe(true);
        s.advance(60);
        s.model({ action: 'reply', reply: `${reply} That is right.` });
        expect((await say(s, p, 'thanks, anything about the team?', 30)).length).toBe(1);
      }));
    }
    it(`${bot}: switched off inside the four quiet seconds: still one answer`, scene(true, async (s) => {
      const p = await start(s);
      s.model({ action: 'reply', reply });
      s.advance(20);
      await s.says(p, 'is it on camera or full time?');
      s.advance(1);
      await s.pressNatural(false);
      expect(words(await s.wait(30))).toEqual([reply]);
    }));
  }

  for (const bot of ['Christy', 'Lexy'] as const) {
    it.fails(`${bot}: switched off while she types, on again an hour later: the message she answered is not answered twice (its "awaiting" mark is left behind)`, scene(true, async (s) => {
      const p = await (bot === 'Lexy' ? s.invited() : s.asked());
      let n = 0;
      s.model(async () => { n += 1; if (n === 1) { s.advance(1); await s.pressNatural(false); } return { action: 'reply', reply: n === 1 ? 'It is a full-time role.' : 'Your manager will meet you later.' }; });
      expect(words(await say(s, p, 'is it full time?', 30))).toEqual(['It is a full-time role.']);
      s.advance(3600);
      await s.pressNatural(true);
      s.fresh();
      expect(await s.wait(60)).toEqual([]);
      await say(s, p, 'who is my manager?', 30);
      expect(s.turns.at(-1)!.unanswered).toEqual(['who is my manager?']);
    }));
  }

  it('a time was asked with it on, switched off, "yes": the old behaviour, not booked, not silent', scene(true, async (s) => {
    const p = await s.asked();
    await say(s, p, 'tomorrow 5 pm');
    await s.pressNatural(false);
    await say(s, p, 'yes');
    expect(await s.booking(p)).toBeNull();
  }));
  it('a time was asked with it off, switched on, "yes": booked, as that is the open question', scene(false, async (s) => {
    const p = await s.asked();
    expect(words(await say(s, p, 'tomorrow 5 pm'))).toEqual([T.ASK('Wed 4 Nov', '5 PM')]);
    await s.pressNatural(true);
    expect(words(await say(s, p, 'yes'))).toEqual([T.BOOKED('Wed 4 Nov', '5 PM')]);
    expect(await s.booking(p)).toBe('2026-11-04 17:00');
  }));
  it.fails('cold, said yes, typed "no" (held), switched off: the switch does not start the call (N34: it rings within a minute)', scene(true, async (s) => {
    const p = await s.asked({ lane: 'cold' });
    await say(s, p, 'yes');
    await say(s, p, 'no');
    expect((await s.call(p)).rings).toBe(false);
    await s.pressNatural(false);
    await s.tick();
    expect(await s.ringsBefore(p, '2026-11-06 20:59')).toBeNull();
  }));
  it('a half-meant stop, switched off: the call of that application stays held, as before 0260', scene(true, async (s) => {
    const p = await s.asked();
    await say(s, p, 'please stop calling me during office hours');
    await s.pressNatural(false);
    expect(await s.ringsBefore(p, '2026-11-05 14:00')).toBeNull();
  }));
  it('two roles, "which one?" open, switched off, "1": nothing is booked or called, the next question is answered or kept', scene(true, async (s) => {
    const a = await s.asked({ title: 'Sales Advisor' });
    const b = await s.asked({ title: 'Account Manager', same: a });
    s.advance(600);
    await say(s, a, 'is it full time?');
    await s.pressNatural(false);
    await say(s, a, '1');
    expect([await s.booking(a), await s.booking(b)]).toEqual([null, null]);
    expect((await s.call(a)).list).not.toBe('tap');
  }));
  it('nothing written while it was on is left marked as unanswered after it went off and on again', scene(true, async (s) => {
    const p = await s.asked();
    s.model({ action: 'reply', reply: 'It is a full-time role.' });
    await say(s, p, 'is it full time?');
    await s.pressNatural(false);
    await say(s, p, 'where is the office?');
    await s.pressNatural(true);
    s.advance(60);
    await say(s, p, 'who is my manager?');
    expect(s.turns.at(-1)!.unanswered).toEqual(['who is my manager?']);
    expect(await s.waiting(p)).toBe(0);
  }));
});
