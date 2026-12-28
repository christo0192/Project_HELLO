/**
 * Ruling N105: the texts of M066 release C, confirmed 2026-12-27, letter by letter. The fixture holds the confirmed
 * words with their examples; this test compares them with what the code really renders. A difference is a mistake in the
 * code: the fixture changes only with a new yes.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { naturalNoDetail, type NoDetailTurn } from '../integrations/whatsapp/natural-manners.js';
import { renderReply } from '../integrations/whatsapp/render.js';
import { asSaidText, saidAgain } from '../integrations/whatsapp/texts.js';
import { HINGLISH_TEXT_CODES } from '../integrations/whatsapp/texts-natural-draft.js';

interface Row { id: string; en: string; hinglish: string }
const F = JSON.parse(readFileSync(new URL('./fixtures/whatsapp-texts-confirmed-release-c.json', import.meta.url), 'utf8')) as {
  example: { slot: string; contact: string };
  noDetail: Row[];
  fixed: (Row & { code: string })[];
  contact: Row;
  lead: { id: string; language: string; text: string }[];
};

const JOB = 'Inside Sales Associate in our Bengaluru office. You will call people who asked about our courses.';
const FIRST = "I don't have that detail here.";
/** The moment each no-detail text is for. */
const MOMENTS: Readonly<Record<string, Partial<NoDetailTurn>>> = {
  T14a: {},
  T14b: { canBook: false },
  T14c: { job: '' },
  T15a: { last: FIRST },
  T15b: { last: FIRST, asked: ['Where is the office?'] },
  T15c: { last: FIRST, asked: ['What is the work?'] },
  T15d: { last: FIRST, job: '' },
};

/** A stored code with the example's day and time, or a pick list. */
const stored = (code: string): string => (/^bklist/.test(code) ? `${code}_20261104_00000003` : /^bk(?:ask|ok|moved|have|taken)$/.test(code) ? `${code}_${F.example.slot}` : code);

describe('N105: the confirmed texts of release C are what goes out', () => {
  it('the fixture is complete', () => {
    expect([F.noDetail.length, F.fixed.length, F.lead.length]).toEqual([7, 49, 3]);
    expect(F.noDetail.map((r) => r.id)).toEqual(Object.keys(MOMENTS));
    // Every Hinglish text of the code was confirmed: none is sent that is not in the list.
    expect([...new Set(F.fixed.map((r) => r.code))].sort()).toEqual([...Object.keys(HINGLISH_TEXT_CODES), 'nat_role'].sort());
  });
  it.each(F.noDetail)('$id: she has no answer, English and Hinglish', (r) => {
    const turn: NoDetailTurn = { last: null, language: 'en', hinglish: false, canBook: true, job: JOB, asked: ['What is the growth plan?'], ...MOMENTS[r.id] };
    expect(naturalNoDetail(turn)).toBe(r.en);
    expect(naturalNoDetail({ ...turn, language: 'hinglish', hinglish: true })).toBe(r.hinglish);
  });
  it.each(F.fixed)('$id: $code', (r) => {
    const titles = '\n1. Sales Associate\n2. Support Lead';
    const role = r.code === 'nat_role';
    const say = (voice: 'en' | 'hi') => renderReply(stored(r.code), null, role ? `${r.en}${titles}` : null, { voice })?.body;
    expect(say('en')).toBe(`${r.en}${role ? titles : ''}`);
    expect(say('hi')).toBe(`${r.hinglish}${role ? titles : ''}`);
  });
  it('H50: the contact after a fallback', () => {
    const tail = (voice: 'en' | 'hi') => {
      const plain = renderReply('fallback', null, null, { voice })!.body;
      const all = renderReply('fallback', F.example.contact, null, { voice })!.body;
      expect(all.startsWith(`${plain} `)).toBe(true);
      return all.slice(plain.length + 1);
    };
    expect(tail('hi')).toBe(F.contact.hinglish);
    // The English line is the one that goes in every chat today: with its full stop, natural chat or not.
    expect(tail('en')).toBe(`${F.contact.en}.`);
  });
  it('L1 to L3: the words before an answer that goes again', () => {
    const language = { English: 'en', Hinglish: 'hinglish', Hindi: 'hi' } as const;
    for (const r of F.lead) {
      expect(asSaidText(language[r.language as keyof typeof language])).toBe(r.text);
      expect(saidAgain('The job is in Pune.', language[r.language as keyof typeof language])).toBe(`${r.text} The job is in Pune.`);
    }
  });
});
