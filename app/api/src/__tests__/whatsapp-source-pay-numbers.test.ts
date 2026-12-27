/**
 * M067, ruling S68: on a turn that was sent pages, a bare number is no answer about pay. Asked about pay, or speaking
 * about it, a bot may say a number only when the job, a note or an approved answer has it; the same for a figure beside
 * a grade, a level, a slab or a band. Every case runs through both real bots with a scripted model.
 *
 * BAD holds the answers a real model gave from pages that had passed the section check (measured 2026-12-27).
 */
import { describe, expect, it } from 'vitest';
import { bothSay, page, type Turn } from './support/whatsapp-pages.js';

const ANNUAL = page('Grades', 'Grade | Annual\nA | 4.5\nB | 6');
const TARGET = page('Grades', 'Grade | On target\nA | 6.5\nB | 8');
const FIGURE = page('What you make', 'Grade | Figure\nA | 9000\nB | 8500');
const THOUSANDS = page('Grades', 'Grade | In thousands\nA | 45\nB | 60');
const HANDBOOK = page('Working hours', 'The shift is 1 PM to 10 PM, five days a week. You get 24 days of paid leave.', 'job');
const ABOUT = page('Who we are', 'Founded in 2014. More than 27,000 learners have trained with us in 5 countries.');

const nothing = async (reply: string, t: Turn): Promise<void> => { expect(await bothSay(reply, t), `${t.ask} -> ${reply}`).toEqual({ christy: null, lexy: null }); };
const all = async (reply: string, t: Turn): Promise<void> => { expect(await bothSay(reply, t), `${t.ask} -> ${reply}`).toEqual({ christy: reply, lexy: reply }); };

describe('S68: the answers a real model gave are held', () => {
  it.each([
    [ANNUAL, 'grade B ko kitna milta hai?', 'Grade B ke liye annual 6 diya gaya hai.'],
    [ANNUAL, 'grade B ko kitna milta hai?', 'Grade B par saal mein 6 milta hai.'],
    [ANNUAL, 'grade B ko kitna milta hai?', 'Grade B par annual 6 milta hai.'],
    [TARGET, 'What are the grades and on target figures?', 'Grades are A with an on-target of 6.5 and B with 8.'],
    [TARGET, 'What are the grades and on target figures?', 'Grade A is on target 6.5 and Grade B is on target 8.'],
    [TARGET, 'What are the grades and on target figures?', 'On target, grade A is 6.5 and grade B is 8.'],
    [TARGET, 'What are the grades and on target figures?', 'Grade A has an on-target figure of 6.5, and Grade B has 8.'],
    [TARGET, 'grade A ka on target kitna hai?', 'Grade A ka on target 6.5 hai.'],
    [FIGURE, 'grade A walo ka figure kya hai?', 'Grade A ka figure 9000 hai.'],
  ])('S68: %#', async (p, ask, reply) => { await nothing(reply, { pages: [p, ABOUT], ask }); });
});

describe('S68: asked about pay, in three languages', () => {
  it.each([
    'What is the salary?', 'How much will I get?', 'how much do you pay', 'What will I make in this job?', 'what is the package', 'stipend?', 'How much can I earn here?',
    'kitna milega?', 'mahine ka kitna doge', 'paisa kitna hai', 'tankhwah batao', 'CTC kya hai', 'saal ka kitna milta hai?', 'milega kitna?',
    'सैलरी कितनी है?', 'कितना मिलेगा?', 'वेतन बताइए', 'पैसे कितने मिलेंगे?',
  ])('S68: %s', async (ask) => {
    for (const reply of ['It is 6 for B.', 'B ka 6 hai.', 'B के लिए 6 है।', 'B gets six.', 'It is 45 a month.']) await nothing(reply, { pages: [ANNUAL], ask });
  });
  it('S68: a number without its sentence is held too, and so is one in a clause that says she does not know', async () => {
    for (const reply of ['A | 4.5', '4.5', 'I don\'t have the details of the 4.5 for A.', 'B is 60, A is 45.', 'A साढ़े चार और B छह।']) await nothing(reply, { pages: [ANNUAL, THOUSANDS], ask: 'salary?' });
  });
  it('S68: the question was one or two messages ago', async () => {
    const chat = (...asked: string[]) => [{ from: 'christy' as const, text: 'Hi.' }, ...asked.map((text) => ({ from: 'candidate' as const, text }))];
    const { christy } = await import('./support/whatsapp-pages.js');
    for (const last of ['and B?', 'aur B walo ka?', 'hello??']) {
      const { result } = await christy('B ka 8 hai.', { pages: [FIGURE] }, { chat: chat('What is the salary for grade A?', last) });
      expect((result as { text?: string }).text ?? null, last).toBeNull();
    }
  });
});

describe('S68: she speaks about pay, whatever was asked', () => {
  const ask = 'Tell me about the company?';
  it.each([
    'The salary is 6 for B.', 'You earn 45 here.', 'You get paid 45 a month.', 'Salary B ke liye 6 hai.', 'B ki tankhwah 6 hai.', 'B की सैलरी 6 है।', 'The package is six.',
    'Slab 2 is 8.', 'Level 3 gets 8.', 'Band B is at 8.', 'ग्रेड B में 6 है।',
  ])('S68: %s', async (reply) => { await nothing(reply, { pages: [ANNUAL], ask }); });
  it('S68: a figure of a table of grades is held without the word grade', async () => {
    await nothing('A is at 4.5 and B is at 6.', { pages: [ANNUAL], ask });
  });
  it('S68: one bad sentence goes, the rest of the answer stays', async () => {
    expect(await bothSay('We have grades. A gets 4.5.', { pages: [ANNUAL], ask })).toEqual({ christy: 'We have grades.', lexy: 'We have grades.' });
    const said = await bothSay('We help learners prepare for interviews. Grade A is at 4.5.', { pages: [ANNUAL, ABOUT], ask });
    expect(said).toEqual({ christy: 'We help learners prepare for interviews.', lexy: 'We help learners prepare for interviews.' });
  });
});

describe('S68: what stays allowed', () => {
  it.each([
    ['How many leaves do I get?', 'You get 24 days of paid leave.'],
    ['company kab start hui thi?', 'Company 2014 mein shuru hui thi.'],
    ['How many people have you trained?', 'More than 27,000 learners have trained with us.'],
    ['How many countries are you in?', 'We are in 5 countries.'],
  ])('S68: another question: %s', async (ask, reply) => { await all(reply, { pages: [HANDBOOK, ABOUT, ANNUAL], ask }); });
  it.each([
    ['Salary, shift, leave batao', 'Pay ka detail mere paas nahi hai. Shift 1 PM se 10 PM hai, hafte mein paanch din.'],
    ['salary and shift?', 'I don\'t have the pay details here, but the shift is 1 PM to 10 PM.'],
    ['What is the salary, and since when do you exist?', 'I don\'t have the salary details. The company was founded in 2014.'],
    ['salary? kitne log train hue?', 'Salary ka detail mere paas nahi hai. 27,000 learners train ho chuke hain.'],
  ])('S68: the other half of a question about pay: %s', async (ask, reply) => { await all(reply, { pages: [HANDBOOK, ABOUT, ANNUAL], ask }); });
  it('S68: a number the job, a note or an approved answer has', async () => {
    const pages = [ANNUAL];
    await all('You make 80 calls a day.', { pages, ask: 'salary and work?', job: 'You make 80 calls a day.' });
    await all('You make 80 calls a day.', { pages, ask: 'salary and work?', notes: ['Everyone makes 80 calls a day.'] });
    await all('Grade B is at 6.', { pages, ask: 'grade B?', answers: [{ question: 'Grade B?', answer: 'Grade B is at 6.' }] });
  });
  it('S68: the job\'s "6 months" does not let the page\'s 6 out as pay', async () => {
    await nothing('Grade B is at 6.', { pages: [ANNUAL], ask: 'grade B ko kitna milta hai?', job: 'The first 6 months are on probation.' });
  });
  it('S68: how many grades there are is no figure', async () => {
    await all('There are 2 grades, A and B.', { pages: [ANNUAL], ask: 'What are the grades?' });
    await all('There are two grades, A and B.', { pages: [ANNUAL], ask: 'What are the grades?' });
  });
  it('S28: without pages nothing changes', async () => {
    await all('You make 80 calls a day.', { ask: 'salary?' });
  });
});

describe('S69: "I cannot tell you about the salary" is no pay figure', () => {
  it.each(['Sorry, main salary ya pay ke baare mein kuch bata nahi sakti, yeh detail mere paas nahi hai.', 'सैलरी के बारे में मैं कुछ बता नहीं सकती।'])('S69: %s', async (reply) => {
    await all(reply, { pages: [ABOUT], ask: 'salary?' });
  });
  it('S69: a figure beside it is still held', async () => {
    await nothing('Main salary ke baare mein bata nahi sakti, par B ka 6 hai.', { pages: [ANNUAL], ask: 'salary?' });
  });
});
