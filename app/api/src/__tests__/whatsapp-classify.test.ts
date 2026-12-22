import { describe, expect, it } from 'vitest';
import { classifyInbound, INBOUND_LISTS, normaliseInbound, type InboundClass } from '../integrations/whatsapp/classify.js';

// Every message is invented. Expected classes follow rulings W10 (yes / no, whole message, any
// negation or delay word means not a yes) and W11 (STOP whole message acts; inside a longer
// message it only asks for a confirmation; "block" is not a STOP word).
const TABLE: ReadonlyArray<readonly [string, InboundClass]> = [
  // Clear yes, English
  ['yes', 'yes'],
  ['Yes', 'yes'],
  ['YES!!!', 'yes'],
  ['Yes.', 'yes'],
  ['yes please', 'yes'],
  ['Yes sir', 'yes'],
  ['yeah', 'yes'],
  ['yep', 'yes'],
  ['ok', 'yes'],
  ['Okay', 'yes'],
  ['ok sir', 'yes'],
  ['sure', 'yes'],
  ['Sure, call me', 'yes'],
  ['call me', 'yes'],
  ['Yes, call me', 'yes'],
  ['yes call me please', 'yes'],
  ['please call me', 'yes'],
  ['interested', 'yes'],
  ['Interested', 'yes'],
  ['I am interested', 'yes'],
  ["I'm interested", 'yes'],
  ['I’m interested!', 'yes'],
  ['yes interested', 'yes'],
  ['intrested', 'yes'],
  ['Yes, I am very interested', 'yes'],
  ['\u{1F44D} yes', 'yes'],
  ['yes \u{1F60A}', 'yes'],
  ['go ahead', 'yes'],
  // Clear yes, Hinglish and Hindi script
  ['haan', 'yes'],
  ['Haan ji', 'yes'],
  ['ji', 'yes'],
  ['ji haan', 'yes'],
  ['haan bhai call karo', 'yes'],
  ['theek hai', 'yes'],
  ['thik hai call kro', 'yes'],
  ['हाँ', 'yes'],
  ['हां जी', 'yes'],
  ['जी हाँ', 'yes'],
  ['ठीक है', 'yes'],
  // Traps that must NOT be a yes
  ['no problem, call me', 'other'],
  ['not now', 'other'],
  ['yes but not today', 'other'],
  ['yes but later', 'other'],
  ['ok but call after 6', 'other'],
  ['yes, call me tomorrow evening', 'other'],
  ['maybe', 'other'],
  ['ok maybe later', 'other'],
  ['call me at 8 pm', 'other'],
  ['who is this?', 'other'],
  ['what is the salary', 'other'],
  ['interested but busy now', 'other'],
  ['haan par abhi nahi', 'other'],
  ['ha', 'other'],
  ['k', 'other'],
  ['\u{1F44D}', 'other'],
  ['\u{1F64F}\u{1F64F}', 'other'],
  ['...', 'other'],
  ['', 'other'],
  ['   ', 'other'],
  ['sir', 'other'],
  ['thank you', 'other'],
  ['ok thank you', 'other'],
  // No
  ['no', 'no'],
  ['No.', 'no'],
  ['nope', 'no'],
  ['no thanks', 'no'],
  ['No thank you', 'no'],
  ['not interested', 'no'],
  ['Not interested sir', 'no'],
  ["I'm not interested", 'no'],
  ['not intrested', 'no'],
  ['not looking for a job', 'no'],
  ['nahi', 'no'],
  ['nhi', 'no'],
  ['nahi chahiye', 'no'],
  ['interested nahi hoon', 'no'],
  ['नहीं', 'no'],
  ['नहीं चाहिए', 'no'],
  // Tomorrow
  ['tomorrow', 'tomorrow'],
  ['call me tomorrow', 'tomorrow'],
  ['Call me tomorrow please', 'tomorrow'],
  ['tmrw', 'tomorrow'],
  ['not today, call tomorrow', 'tomorrow'],
  ['kal', 'tomorrow'],
  ['kal call karo', 'tomorrow'],
  ['कल कॉल करो', 'tomorrow'],
  // STOP, whole message (acts at once)
  ['stop', 'stop'],
  ['STOP', 'stop'],
  ['Stop!!!', 'stop'],
  ['please stop', 'stop'],
  ['stop calling me', 'stop'],
  ['Stop calling me please', 'stop'],
  ["Don't call me", 'stop'],
  ['dont call me again', 'stop'],
  ['do not call me', 'stop'],
  ['unsubscribe', 'stop'],
  ['opt out', 'stop'],
  ['remove my number', 'stop'],
  ['No more calls please', 'stop'],
  ['leave me alone', 'stop'],
  ['band karo', 'stop'],
  ['Band kro', 'stop'],
  ['call mat karo', 'stop'],
  ['call mt kro bhai', 'stop'],
  ['message mat karo', 'stop'],
  ['pareshan mat karo', 'stop'],
  ['बंद करो', 'stop'],
  ['कॉल मत करो', 'stop'],
  ['मुझे कॉल मत करो', 'stop'],
  ['परेशान मत करो', 'stop'],
  // STOP phrase inside a longer message: confirmation only, never a do-not-call
  // Simulation 2026-12-22 (problem 7): a "don't call" that only names a time is not a STOP. The confirmation held
  // the call and, unanswered for 48 hours, closed the cycle as an opt-out for someone who wanted the call later;
  // these now go to the chat (which can still propose the confirmation or "tomorrow").
  ["don't call me now, call after 6", 'other'],
  ['Do not call before 6pm please', 'other'],
  ['I am in office, dont call me during work hours', 'other'],
  ['stop, I already have a job', 'stop_maybe'],
  ['abhi call mat karo, shaam ko karna', 'other'],
  ['please remove my number from your list, I never applied', 'stop_maybe'],
  // Not STOP words
  ['block', 'other'],
  ["I'm in a meeting block till 5", 'other'],
  ['I am at the bus stop, will reply soon', 'other'],
  ['nonstop meetings today', 'other'],
];

describe('classifyInbound: the wide table', () => {
  it.each(TABLE)('%j -> %s', (text, expected) => {
    expect(classifyInbound(text)).toBe(expected);
  });
});

describe('classifyInbound: edges', () => {
  it('a very long message is never a whole-message match', () => {
    expect(classifyInbound(`yes ${'really '.repeat(800)}`)).toBe('other');
    expect(classifyInbound('interested '.repeat(500))).toBe('other');
  });

  it('a STOP phrase deep inside a long message is still found (confirmation, not stop)', () => {
    const text = `${'I wanted to tell you about my week. '.repeat(40)}Please do not call me again.`;
    expect(text.length).toBeGreaterThan(1000);
    expect(classifyInbound(text)).toBe('stop_maybe');
  });

  it('text past 4,096 characters is not read', () => {
    const text = `${'a '.repeat(2100)} stop calling me`;
    expect(classifyInbound(text)).toBe('other');
  });

  it('never throws on odd input', () => {
    for (const odd of [null, undefined, 42, {}, [], '\u0000', '\uD800', 'x'.repeat(100_000)]) {
      expect(() => classifyInbound(odd as unknown as string)).not.toThrow();
    }
    expect(classifyInbound(null as unknown as string)).toBe('other');
  });

  it('is fast enough for a webhook request', () => {
    const start = performance.now();
    for (let i = 0; i < 2000; i += 1) classifyInbound(`message number ${i} with some words, call me maybe later`);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('classifyInbound: the lists themselves', () => {
  it('no phrase is on two lists', () => {
    const lists = Object.entries(INBOUND_LISTS);
    for (const [a, setA] of lists) {
      for (const [b, setB] of lists) {
        if (a >= b) continue;
        for (const phrase of setA) expect(setB.has(phrase), `${phrase} on ${a} and ${b}`).toBe(false);
      }
    }
  });

  it('"block" is not on the STOP list (W11)', () => {
    expect(INBOUND_LISTS.stop.has('block')).toBe(false);
  });

  it('every yes phrase is free of negation and delay words', () => {
    for (const phrase of INBOUND_LISTS.yes) {
      expect(classifyInbound(phrase), phrase).toBe('yes');
    }
  });

  it('normalising drops punctuation and emoji and folds apostrophes', () => {
    expect(normaliseInbound("Don’t   CALL me!!! \u{1F621}")).toEqual(['dont', 'call', 'me']);
    expect(normaliseInbound('\u{1F44D}\u{1F44D}')).toEqual([]);
  });
});
