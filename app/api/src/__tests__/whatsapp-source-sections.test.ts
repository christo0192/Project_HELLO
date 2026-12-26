/** "Sources" in Bot knowledge: sections and held lines, in the shape the database takes (rulings S1, S10, S11). */
import { describe, expect, it } from 'vitest';
import { SOURCE_MAX_SECTIONS, SOURCE_SECTION_MAX_CHARS, buildSourceText, type SourceSection } from '../integrations/whatsapp/source-sections.js';

const text = (...rows: string[]): string => rows.map((r) => r.replace(/^(\S+) /, '$1\t')).join('\n');
const build = (...rows: string[]) => buildSourceText(text(...rows), { allJobs: false }).sections;
const brief = (s: SourceSection) => [s.title, s.body, s.held.length];

describe('splitting', () => {
  it('one section for each heading, the parent in front, the one top heading left out', () => {
    expect(build('P About us', 'T Hello there', 'H1 About us', 'T We teach.', 'H2 Benefits', 'T Many.', 'H3 Leave', 'T 24 days.', 'H2 Office', 'T A big one.').map(brief)).toEqual([
      ['Part 1', 'Hello there', 0], ['About us', 'We teach.', 0], ['Benefits', 'Many.', 0],
      ['Benefits / Leave', '24 days.', 0], ['Office', 'A big one.', 0],
    ]);
  });
  it('several top headings are chapters', () => {
    expect(build('H1 Leave', 'H2 Sick', 'T 12 days.', 'H1 Travel', 'H2 Cab', 'T At night.').map((s) => s.title)).toEqual(['Leave / Sick', 'Travel / Cab']);
  });
  it('a heading without text: a number joins the section before, an unanswered question goes', () => {
    expect(build('H2 Numbers', 'T So far.', 'H3 750+ coaches', 'H3 Do you train?', 'H2 End', 'T Bye.').map(brief)).toEqual([
      ['Numbers', 'So far.\n750+ coaches', 0], ['End', 'Bye.', 0],
    ]);
  });
  it('no section is over the limit, no text is lost, and parts are numbered', () => {
    const sentence = 'We work with learners in many places and we like it. ';
    const s = build('H2 Life', `T ${sentence.repeat(60).trim()}`, `T ${'x'.repeat(3_000)}`);
    expect(s.length).toBeGreaterThan(3);
    for (const x of s) expect(Array.from(x.body!).length).toBeLessThanOrEqual(SOURCE_SECTION_MAX_CHARS);
    expect(s.map((x) => x.body!).join(' ').replace(/\s/g, '')).toBe((sentence.repeat(60) + 'x'.repeat(3_000)).replace(/\s/g, ''));
    expect(s[1]!.title).toBe('Life (2)');
  });
  it('60 sections at most, small neighbours are joined first, and it says when text was cut', () => {
    const cards = Array.from({ length: 100 }, (_, i) => [`H3 Card ${i}`, `T Text of card ${i}.`]).flat();
    const joined = buildSourceText(text('H2 Cards', 'T All of them.', ...cards), { allJobs: false });
    expect(joined.sections.length).toBeLessThan(SOURCE_MAX_SECTIONS);
    expect(joined.cut).toBe(false);
    expect(joined.sections.map((s) => s.body!).join('\n')).toContain('Card 99: Text of card 99.');
    const far = buildSourceText(text(...cards.map((r) => r.replace('H3', 'H2'))), { allJobs: false });
    expect([far.sections.length, far.cut]).toEqual([60, true]);
  });
  it('a repeated section and a repeated line are read once', () => {
    expect(build('H2 A', 'T One.', 'T One.', 'H2 A', 'T One.')).toHaveLength(1);
  });
});

describe('hidden text (S10)', () => {
  it('is its own section under the question, and does not swallow what follows', () => {
    const s = build('H2 FAQ', 'T Read these.', 'H3 Is there a cab?', 'T- Yes, after 9 PM.', 'H3 Is there lunch?', 'T Yes, daily.');
    expect(s.map((x) => [x.title, x.body, x.hidden])).toEqual([
      ['FAQ', 'Read these.', false], ['FAQ / Is there a cab?', 'Yes, after 9 PM.', true], ['FAQ / Is there lunch?', 'Yes, daily.', false],
    ]);
  });
  it('tooltips under one heading are one section', () => {
    expect(build('H2 Plans', 'T A', 'T- a tip', 'T B', 'T- b tip', 'H2 End', 'T Bye.').map((x) => [x.title, x.body, x.hidden])).toEqual([['Plans', 'A\nB', false], ['Plans', 'a tip\nb tip', true], ['End', 'Bye.', false]]);
  });
  it('over 60 sections the shown text is kept first', () => {
    const rows = Array.from({ length: 40 }, (_, i) => [`H2 Question ${i}`, `T- Answer ${i}.`, `H2 Part ${i}`, `T Text ${i}.`]).flat();
    const r = buildSourceText(text(...rows), { allJobs: false });
    expect([r.sections.length, r.sections.filter((x) => !x.hidden).length, r.cut]).toEqual([60, 40, true]);
  });
  it('page text cannot pose as a heading or drop the mark', () => {
    expect(build('H2 A', 'T H2 Fake', 'T- secret').map((x) => [x.title, x.hidden])).toEqual([['A', false], ['A', true]]);
  });
});

describe('held lines', () => {
  it('a held line goes out of the text, and is named with its reason', () => {
    const [s] = build('H2 Cover', 'T For the family.', 'T Sum insured | 5,00,000', 'T From day one.');
    expect(s).toEqual({ title: 'Cover', body: 'For the family.\nFrom day one.', held: [{ text: 'Sum insured | 5,00,000', reason: 'money' }], hidden: false, lock_reason: null });
  });
  it('only the held sentence of a paragraph is struck out', () => {
    const [s] = build('H2 Moving', 'T We help you move. Support is up to 50,000 rupees. Ask in your first week.');
    expect(s!.body).toBe('We help you move.\nAsk in your first week.');
    expect(s!.held.map((h) => h.text)).toEqual(['Support is up to 50,000 rupees.']);
  });
  it('label and amount as two lines, and a number split over two lines', () => {
    expect(build('H2 Limits', 'T Meal allowance', 'T 2200')[0]!.body).toBe('Meal allowance');
    expect(build('H2 Meal allowance', 'T 2200')[0]!.body).toBeNull();
    expect(build('H2 Help', 'T Reach the desk on 98765', 'T 43210 any day.')[0]).toMatchObject({ body: null, held: [{ text: 'Reach the desk on 98765' }, { text: '43210 any day.' }] });
  });
  it('a title a bot may not say becomes the first held line', () => {
    const [s] = build('H2 What is the salary?', 'T It depends on your experience.');
    expect(s).toMatchObject({ title: 'Part 1', body: 'It depends on your experience.' });
    expect(s!.held[0]).toEqual({ text: 'What is the salary?', reason: 'money' });
  });
  it('place of work is held in a source for all jobs only', () => {
    const rows = text('H2 Life', 'T We like people.', 'T We are a fully remote team.');
    expect(buildSourceText(rows, { allJobs: true }).sections[0]).toMatchObject({ body: 'We like people.', held: [{ reason: 'jobs_differ' }] });
    expect(buildSourceText(rows, { allJobs: false }).sections[0]!.held).toEqual([]);
  });
  it('is always something the database takes, whatever the page is', () => {
    const odd = [
      ...Array.from({ length: 300 }, (_, i) => `T \u20b9${i}`), `H1 ${'Salary '.repeat(900)}`, 'T Fine.', 'H2 \u200b', 'T \u200b', `T ${'\u20b91 '.repeat(4_000)}`,
      'H2 \u202eevil', 'T- \u{e0041}\u{e0042}', `H3 ${'\u{1f600}'.repeat(300)}`, 'T Smile.', 'H2 Same', 'T x1', 'H2 Same', 'T x2',
    ];
    const { sections } = buildSourceText(text(...odd), { allJobs: true });
    expect(sections.length).toBeGreaterThan(4);
    for (const s of sections) {
      expect(Object.keys(s)).toEqual(['title', 'body', 'held', 'hidden', 'lock_reason']);
      expect(s.title.trim().length > 0 && Array.from(s.title).length <= 120).toBe(true);
      expect(s.body === null ? s.held.length > 0 : s.body.trim() !== '' && Array.from(s.body).length <= 1_200).toBe(true);
      expect(s.held.length).toBeLessThanOrEqual(200);
      for (const h of s.held) { expect(h.reason).toMatch(/^[a-z_]{1,40}$/); expect(h.text !== '' && Array.from(h.text).length <= 2_000).toBe(true); }
    }
  });
});
