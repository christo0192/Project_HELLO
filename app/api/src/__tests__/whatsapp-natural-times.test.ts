/**
 * M066 release B, "Everyday times": what the API adds to a message, the words of every new code, the model's line.
 * The reader itself: whatsapp-natural-time.test.ts. What the database does with it: whatsapp_natural_times_assert.sql.
 * Invented data only.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import { isSoftNo } from '../integrations/whatsapp/natural-read.js';
import { renderReply } from '../integrations/whatsapp/render.js';
import * as texts from '../integrations/whatsapp/texts-times.js';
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

  it('T5: only a whole message that puts the decision off is soft', () => {
    for (const t of ['dekhte hain', 'Will let you know.', 'let me think', 'baad me bata dungi', 'I will try']) {
      expect(isSoftNo(t), t).toBe(true);
      expect(say(t).nat?.soft, t).toBe(true);
    }
    for (const t of ['will you let me know the salary?', 'let me know the location', 'i will let you know after i talk to my family about the shift', 'no', 'not interested', 'try calling now', '']) {
      expect(isSoftNo(t), t).toBe(false);
    }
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

  it('T5: the soft no', () => {
    expect(buttons('nat_soft')).toEqual({ body: texts.TIMES_SOFT, buttons: [{ label: 'Other times', choice: 'times' }, { label: 'Not interested', choice: 'no' }] });
    expect(buttons('nat_soft_cold').body).toBe(texts.TIMES_SOFT_COLD);
    expect(buttons('nat_soft_cold').buttons.map((b) => b.label)).toEqual(['Yes, call me', 'Not interested']);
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

  it('plain texts: no dash, no curly quote, no emoji; each one marked for the owner', () => {
    const src = readFileSync(resolve(__dirname, '../integrations/whatsapp/texts-times.ts'), 'utf8');
    for (const t of texts.TIMES_CANDIDATE_TEXTS) expect(t).toMatch(/^[ -~]+$/);
    for (const t of texts.TIMES_CANDIDATE_TEXTS) expect(t).not.toMatch(/ - |--/);
    expect(src.match(/^\/\*\* not yet confirmed/gm)).toHaveLength(texts.TIMES_CANDIDATE_TEXTS.length);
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
