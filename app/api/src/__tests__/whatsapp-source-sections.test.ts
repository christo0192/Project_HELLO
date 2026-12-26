/** "Sources" in Bot knowledge: sections and held lines, in the shape the database takes (rulings S1, S10, S11). */
import { describe, expect, it } from 'vitest';
import { SOURCE_MAX_SECTIONS, SOURCE_SECTION_MAX_CHARS, buildSourceText, buildSourceTextInSteps, type SourceSection } from '../integrations/whatsapp/source-sections.js';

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

describe('S31: no text of any length reaches a pattern', () => {
  const once = (rows: string[]): number => { const at = performance.now(); buildSourceText(text(...rows), { allJobs: true }); return performance.now() - at; };
  /** The better of two runs: the limit is for the code, not for what else the machine is doing. */
  const took = (rows: string[]): number => Math.min(once(rows), once(rows));
  const long = 'a'.repeat(140_000);
  it.each([
    ['a heading', [`H1 ${long}`, 'T Text.']], ['a page title', [`P ${long}`, 'T Text.']], ['a paragraph', [`T ${long}`]],
    ['a table cell', [`T Grade | ${long}`, 'T A | 1']], ['a heading of words', [`H2 ${'if you ask '.repeat(12_700)}`, 'T Text.']],
    ['a heading of numbers', [`H2 ${'25,000 '.repeat(20_000)}`, 'T Text.']],
  ])('%s of 140,000 letters takes less than a second', (_name, rows) => {
    expect(took(rows)).toBeLessThan(1_000);
  });
  it('a long heading is cut at a word, and the rest is text under it: nothing is lost', () => {
    const words = Array.from({ length: 90 }, (_, i) => `word${i}`).join(' ');
    const [s] = build(`H2 ${words}`, 'T Text.');
    expect(s!.title.startsWith('word0 word1')).toBe(true);
    expect(s!.body).toMatch(/word89\nText\.$/);
  });
  it('stops checking when 60 sections are full, and still says that text was cut', () => {
    const many = Array.from({ length: 6_000 }, (_, i) => [`H2 Topic ${i}`, `T ${'We help engineers grow in many places. '.repeat(20)}${i}`]).flat();
    const at = performance.now();
    const r = buildSourceText(text(...many), { allJobs: true });
    expect([r.sections.length, r.cut]).toEqual([60, true]);
    expect(performance.now() - at).toBeLessThan(2_000);
  });
  it('gives the thread back while it works, with the same answer', async () => {
    const rows = text(...Array.from({ length: 60 }, (_, i) => [`H2 Topic ${i}`, ...Array.from({ length: 12 }, (__, k) => `T We help engineers grow in place ${i} and ${k}, and we like it a lot.`)]).flat());
    let turns = 0;
    let on = true;
    const tick = (): void => { turns += 1; if (on) setImmediate(tick); };
    setImmediate(tick);
    const r = await buildSourceTextInSteps(rows, { allJobs: true });
    on = false;
    expect(turns).toBeGreaterThan(1);
    expect(r).toEqual(buildSourceText(rows, { allJobs: true }));
  });
});

describe('S56: one very long line', () => {
  it('S56: is cut without counting it again for every word, and no text is lost', () => {
    const words = 'We help engineers grow in their careers and '.repeat(3_400).trim();
    const at = performance.now();
    const lines = build(`T ${words}`).map((s) => s.body);
    expect(performance.now() - at).toBeLessThan(5_000);
    expect(lines).toHaveLength(60);
    expect(lines.every((l) => l !== null && l.length <= 1_200 && l.length > 1_150)).toBe(true);
    expect(words.startsWith(lines.join(' '))).toBe(true);
  });
  it('S56: a line of short sentences and a word longer than a section', () => {
    const long = `${'Aa b. '.repeat(400)}${'x'.repeat(1_500)}`;
    const got = build(`T ${long}`).map((s) => s.body ?? '').join(' ');
    expect(got.replace(/\s/g, '')).toBe(long.replace(/\s/g, ''));
  });
});

describe('S32: a table about pay is one thing', () => {
  const locked = (...rows: string[]) => build(...rows).map((s) => [s.title, s.body, s.lock_reason, s.held.length, new Set(s.held.map((h) => h.reason)).size]);
  it.each([
    ['the header is pay', ['H2 Pay grid', 'T Grade | Monthly pay', 'T A | 9000', 'T B | 8500', 'T C | 7000', 'T D | 6500'], 'Pay grid', 5],
    ['the header has the unit', ['H2 Grades and notice', 'T Grade | Monthly amount in rupees', 'T A | 9000', 'T B | 8500'], 'Grades and notice', 3],
    ['the title is pay', ['H2 Monthly pay by grade', 'T Grade | Amount', 'T A | 9000', 'T B | 8500'], 'Monthly pay by grade', 3],
    ['a title and no header', ['H2 Compensation', 'T A | 9000', 'T B | 8500'], 'Compensation', 2],
    ['small figures', ['H2 Grades', 'T Grade | CTC (LPA)', 'T A | 4.5', 'T B | 6', 'T C | 8.2'], 'Grades', 4],
    ['three cells', ['H2 Grades', 'T Grade | City | CTC in lakh', 'T A | Pune | 4.5', 'T B | Pune | 6'], 'Grades', 3],
    ['with commas', ['H2 Grades', 'T Grade | Monthly pay', 'T A | 25,000', 'T B | 32,000'], 'Grades', 3],
    ['the title above it is pay', ['H2 Salary', 'H3 Sales', 'T A | 9000', 'T B | 8500'], 'Sales', 2],
    ['Hindi', ['H2 \u0917\u094d\u0930\u0947\u0921', 'T \u0917\u094d\u0930\u0947\u0921 | \u0935\u0947\u0924\u0928', 'T A | 9000', 'T B | 8500'], '\u0917\u094d\u0930\u0947\u0921', 3],
    ['a line above the table', ['H2 Grades', 'T Monthly pay', 'T A | 9000', 'T B | 8500'], 'Grades', 2],
  ])('%s: the section cannot be used and every row is held', (_name, rows, title, lines) => {
    const all = locked(...rows);
    expect(all.find((s) => s[2] === 'money')).toEqual([title.includes('Grades') && all.length > 1 ? `${title} (table)` : title, null, 'money', lines, 1]);
    expect(all.filter((s) => s[2] !== 'money').every((s) => !/\d{4}/.test(String(s[1] ?? '')))).toBe(true);
  });
  it('the text around a pay table stays usable, under its own name', () => {
    const s = build('H2 Joining us', 'T You meet the team on day one.', 'T Grade | Monthly pay', 'T A | 9000', 'T B | 8500', 'T Lunch is served at 1 PM.');
    expect(s.map((x) => [x.title, x.body, x.lock_reason])).toEqual([
      ['Joining us', 'You meet the team on day one.\nLunch is served at 1 PM.', null], ['Joining us (table)', null, 'money'],
    ]);
  });
  it('a pay row in another table: every row with a number is held, the others stay', () => {
    const [s] = build('H2 Facts', 'T Offices | 2', 'T Founded | early', 'T Stipend | see your letter');
    expect(s).toMatchObject({ body: 'Founded | early', lock_reason: null });
    expect(s!.held.map((h) => h.text)).toEqual(['Offices | 2', 'Stipend | see your letter']);
  });
  it('a table without a pay word is untouched, and one cell row alone is no table', () => {
    expect(build('H2 Health cover', 'T Who | From', 'T Self | day 1', 'T Family | day 30').map(brief)).toEqual([['Health cover', 'Who | From\nSelf | day 1\nFamily | day 30', 0]]);
    expect(build('H2 Shift', 'T Team | Hours').map(brief)).toEqual([['Shift', 'Team | Hours', 0]]);
  });
  it('cells drawn as blocks: the bare figures go when a cell is about pay', () => {
    const [s] = build('H2 Joining', 'T Monthly pay for a new joiner', 'T 9500', 'T Weekly offs', 'T 2', 'T Buddy');
    // The label alone gives nothing away.
    expect(s!.body).toBe('Monthly pay for a new joiner\nWeekly offs\nBuddy');
    expect(s!.held.map((h) => h.text)).toEqual(['9500', '2']);
  });
  it('the text cannot free itself: a table of a pay title stays locked over several sections', () => {
    const rows = Array.from({ length: 80 }, (_, i) => `T Grade ${i} of the sales team in the city office | ${9_000 + i}`);
    const s = build('H2 Pay', 'T Grade | Amount', ...rows);
    expect(s.length).toBeGreaterThan(1);
    expect(s.every((x) => x.body === null && x.lock_reason === 'money')).toBe(true);
  });
  it.each([
    ['H2 What you earn', 'T Grade | Per month', 'T A | 9000', 'T B | 8500'],
    ['H2 Grades', 'T Grade | Slab', 'T A | 4.5', 'T B | 6'],
    ['H2 Grades', 'T Grade | OTE', 'T A | 6.5', 'T B | 8'],
    ['H2 Grades', 'T Grade | Fixed | Variable', 'T A | 4.5 | 1', 'T B | 6 | 2'],
    ['H2 Grade', 'T Grade | Mahine ka', 'T A | 9000', 'T B | 8500'],
    ['H2 Grades', 'T Grade | Monthly', 'T A | 9000', 'T B | 8500'],
    ['H2 Grades', 'T Grade | Per annum', 'T A | 4.5', 'T B | 6'],
    ['H2 Grades', 'T Grade | A year', 'T A | 4.5', 'T B | 6'],
    ['H2 Grades', 'T Grade | Maasik', 'T A | 9000', 'T B | 8500'],
    ['H2 \u0917\u094d\u0930\u0947\u0921', 'T \u0917\u094d\u0930\u0947\u0921 | \u092e\u093e\u0938\u093f\u0915', 'T A | 9000', 'T B | 8500'],
    ['H2 \u0917\u094d\u0930\u0947\u0921', 'T \u0917\u094d\u0930\u0947\u0921 | \u092e\u0939\u0940\u0928\u0947 \u0915\u093e', 'T A | 9000', 'T B | 8500'],
    ['H2 Per month', 'T A | 9000', 'T B | 8500'],
    ['H2 Grades', 'T Role | Package', 'T Sales | 4.5', 'T Lead | 6'],
  ])('S51: %s / %s: a pay table without a pay word cannot be used', (...rows) => {
    const s = build(...rows);
    expect(s.map((x) => [x.body, x.lock_reason])).toEqual([[null, 'money']]);
  });
  it('S51: under a title about pay every line with a figure is held, in a list too', () => {
    const [bands] = build('H2 Salary bands', 'T L1 - 4.5', 'T L2 - 6', 'T L3 - 8.2');
    expect(bands).toMatchObject({ body: null });
    expect(bands!.held.map((h) => h.text)).toEqual(['Salary bands', 'L1 - 4.5', 'L2 - 6', 'L3 - 8.2']);
    expect(build('H2 What we pay', 'T Grade A: 9000', 'T Grade B: 8500')[0]!.body).toBeNull();
    expect(build('H2 Pay', 'H3 Sales team', 'T Associate', 'T 4.5', 'T Lead', 'T 6')[0]!.body).toBe('Associate\nLead');
  });
  it('S54: a title about pay locks the table and lines with a figure, not what is said about insurance and leave', () => {
    const s = build('H2 Pay and benefits', 'T We cover health insurance for the whole family.', 'T You get 18 paid leaves.', 'T Raises: 12', 'T Benefit | Who', 'T Laptop | Everybody', 'T Gym | Bengaluru');
    expect(s.map((x) => [x.title, x.body, x.lock_reason])).toEqual([
      ['Pay and benefits', 'We cover health insurance for the whole family.\nYou get 18 paid leaves.', null], ['Pay and benefits (table)', null, 'money'],
    ]);
    // A benefit that is itself pay is no way around it.
    expect(build('H2 Pay and benefits', 'T Medical allowance 1250')[0]!.body).toBeNull();
  });
  it.each([
    ['H2 Weekly plan', 'T Day | Class | Pay attention to', 'T Monday | SQL | Joins', 'T Friday | Python | Lists, 2 hours'],
    ['H2 Leave', 'T Type | Days | With pay', 'T Sick | 12 | Yes', 'T Casual | 7 | Yes'],
    ['H2 Leave policy', 'T Leave | Days a year', 'T Earned leave | 18', 'T Sick leave | 12'],
    ['H2 Course packages', 'T Package | Weeks | Mentors', 'T Basic | 8 | 2', 'T Full | 16 | 5'],
    ['H2 Our learning packages', 'T Name | Live classes', 'T Starter | 12', 'T Pro | 40'],
    ['H2 Team rhythm', 'T Team | Calls per month', 'T Sales | 12', 'T Tech | 4'],
  ])('S54: %s / %s is no pay table', (...rows) => {
    const s = build(...rows);
    expect(s.map((x) => [x.lock_reason, x.held.length])).toEqual([[null, 0]]);
  });
  it.each([
    ['H2 Our reach', 'T Country | Learners in lakh', 'T India | 2', 'T USA | 1'],
    ['H2 Class plan', 'T Week | Class | Bonus session', 'T 1 | Arrays | Yes', 'T 2 | Trees | No'],
    ['H2 Marketing team', 'T Area | Pay per click | SEO', 'T People | 6 | 4', 'T Offices | 1 | 2'],
  ])('S54: %s / %s: the rows stay usable', (...rows) => {
    const [s] = build(...rows);
    expect(s!.lock_reason).toBeNull();
    expect(s!.body).toContain(rows[2]!.slice(2));
    expect(s!.body).toContain(rows[3]!.slice(2));
  });
});
