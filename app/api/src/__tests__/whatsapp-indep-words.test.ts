/**
 * Independent table of short typed answers (M066 N6, N11, N17 for release A): the meaning a careful person gives
 * them, written before natural-read.ts was opened, against what the code reads.
 *
 * WRONG lists the words where the code answers something else and the table is right; each is an expected failure.
 * CODE_IS_RIGHT lists the words where the code differs and, on second look, the code has the better reading.
 */
import { describe, expect, it } from 'vitest';
import { classifyInbound } from '../integrations/whatsapp/classify.js';
import { readNatural } from '../integrations/whatsapp/natural-read.js';
import { CODE_IS_RIGHT, UNREAD, WORDS, WRONG, type Meaning } from './fixtures/whatsapp-indep-words.js';

function codeReads(text: string): Meaning {
  if (classifyInbound(text) === 'stop') return 'stop';
  const a = readNatural(text).ans;
  if (a === undefined) return 'none';
  if (a === 'want') return 'explicit';
  if (a === 'not_int') return 'no';
  return a;
}

describe('short typed answers, read as a careful person reads them', () => {
  it('has at least 150 different rows', () => {
    expect(new Set(WORDS.map((w) => w[0])).size).toBeGreaterThanOrEqual(150);
  });
  it('knows every disagreement, and no more', () => {
    const differ = WORDS.filter(([t, m]) => codeReads(t) !== m).map(([t, m]) => `${t} | ${m} | ${codeReads(t)}`);
    const known = [...WRONG, ...UNREAD, ...CODE_IS_RIGHT].map(([t]) => t);
    expect(differ.filter((d) => !known.includes(d.split(' | ')[0]!))).toEqual([]);
  });
  const skip = new Set([...WRONG, ...UNREAD, ...CODE_IS_RIGHT].map(([t]) => t));
  for (const [text, meaning] of WORDS.filter(([t]) => !skip.has(t))) {
    it(`"${text}" is ${meaning}`, () => { expect(codeReads(text)).toBe(meaning); });
  }
  for (const [text, why] of WRONG) {
    it.fails(`"${text}": ${why}`, () => { expect(codeReads(text)).toBe(WORDS.find((w) => w[0] === text)![1]); });
  }
  for (const [text] of UNREAD) {
    it.fails(`"${text}" is not read (it goes to the chat)`, () => { expect(codeReads(text)).toBe(WORDS.find((w) => w[0] === text)![1]); });
  }
  for (const [text, reads, why] of CODE_IS_RIGHT) {
    it(`"${text}" is read as ${reads}: ${why}`, () => { expect(codeReads(text)).toBe(reads); });
  }
});
