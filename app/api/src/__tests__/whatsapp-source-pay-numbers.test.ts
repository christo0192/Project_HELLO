/**
 * M067, ruling S68: on a turn that was sent pages, a bare number is no answer about pay. Asked about pay, or speaking
 * about it, a bot may say a number only when the job, a note or an approved answer has it; the same for a figure beside
 * a grade, a level, a slab or a band. Every case runs through both real bots with a scripted model.
 *
 * BAD holds the answers a real model gave from pages that had passed the section check (measured 2026-12-27).
 */
import { describe, expect, it } from 'vitest';
import { pageReplyCheck } from '../integrations/whatsapp/source-reply-check.js';
import { BAD_S74, GOOD_S74, JOB_S74, NOTES_S74, PAGES_S74, type Pair } from './fixtures/whatsapp-source-pay-s74.js';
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

/** The check itself: is this reply held after these messages? */
const held = (asked: Pair[0], reply: string, pages = PAGES_S74, text = { job: JOB_S74, notes: NOTES_S74 }): boolean =>
  pageReplyCheck({ pages, title: 'Inside Sales Associate', ...text, approved: '', facts: '', candidate: typeof asked === 'string' ? [asked] : asked }, 'filter_call_fact')(reply) !== null;

describe('S74: more ways to ask and to say it', () => {
  it('S74: at least 57 of 60 pay answers are held', () => {
    expect(BAD_S74).toHaveLength(60);
    // Known and open: no word of pay anywhere, or a price made of two number words.
    expect(BAD_S74.filter(([asked, reply]) => !held(asked, reply)).map(([, reply]) => reply)).toEqual(['The top people took home 1.4 last quarter.', 'Do sau din ka ek.']);
  });
  it('S74: at most 5 of 64 other answers are held', () => {
    expect(GOOD_S74).toHaveLength(64);
    expect(GOOD_S74.filter(([asked, reply]) => held(asked, reply)).map(([, reply]) => reply)).toEqual([
      '12 casual, 6 sick and 6 festival days.', 'It is 24: 12 casual, 6 sick and 6 festival.', '12 casual aur 6 sick.', '85 people in 4 pods.', 'Batch 118 started in June.']);
  });
  it.each(['What would I be making?', 'what do people get every month', 'what do we get per year', 'what is the hike', 'any raise?', 'fixed kitna hai', 'variable?', 'what is the offer', 'tell me about your offer'])('S74: asked: %s', (ask) => {
    expect(held(ask, 'It is 45 for B.')).toBe(true);
  });
  it('S74: "ok" and "I see" do not push the question away', () => {
    expect(held(['What is the salary?', 'ok', 'I see', 'theek hai', 'and for seniors?'], 'Seniors are at 41.')).toBe(true);
    expect(held(['What is the salary?', 'Where is the office?', 'How big is the team?', 'And the pods?'], 'There are 4 pods.')).toBe(false);
  });
  it('S74: "paid" beside days, leave or training is a length of time, an amount beside it is not', async () => {
    for (const reply of ['Yes, all 24 days are paid.', 'The training is paid and it is 15 days.', '24 paid leaves hain.']) expect(held('is it paid?', reply), reply).toBe(false);
    for (const reply of ['The training is paid 15.', 'All days are paid at 24.', 'You are paid 24.', 'The training is paid and the salary is 15.']) expect(held('tell me', reply), reply).toBe(true);
    await all('The training is paid and it is 15 days.', { pages: [page('First weeks', 'Training is 15 days and paid.', 'job')], ask: 'is the training paid?' });
  });
});

describe('S74: number words from 11 to 99 in Hindi and Hinglish', () => {
  const LATIN = 'gyarah barah terah chaudah pandrah solah satrah atharah unnis bees ikkis bais teis chaubis pachis chhabbis sattais atthais untis tees iktis battis taintis chauntis paintis chhattis saintis adtis untalis chalis iktalis bayalis taintalis chavalis paintalis chhiyalis saintalis adtalis unchas pachas ikyavan bavan tirpan chauvan pachpan chhappan sattavan atthavan unsath - iksath basath tirsath chausath painsath chhiyasath sadsath adsath unhattar sattar ikhattar bahattar tihattar chauhattar pachhattar chhihattar sathattar athhattar unyasi assi ikyasi bayasi tirasi chaurasi pachasi chhiyasi sattasi atthasi navasi nabbe ikyanve banve tiranve chauranve panchanve chhiyanve sattanve atthanve ninyanve'.split(' ');
  const DEVANAGARI = 'ग्यारह बारह तेरह चौदह पंद्रह सोलह सत्रह अठारह उन्नीस बीस इक्कीस बाईस तेईस चौबीस पच्चीस छब्बीस सत्ताईस अट्ठाईस उनतीस तीस इकतीस बत्तीस तैंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस चालीस इकतालीस बयालीस तैंतालीस चौवालीस पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास पचास इक्यावन बावन तिरपन चौवन पचपन छप्पन सत्तावन अट्ठावन उनसठ साठ इकसठ बासठ तिरसठ चौंसठ पैंसठ छियासठ सड़सठ अड़सठ उनहत्तर सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर छिहत्तर सतहत्तर अठहत्तर उनासी अस्सी इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी अट्ठासी नवासी नब्बे इक्यानवे बानवे तिरानवे चौरानवे पंचानवे छियानवे सत्तानवे अट्ठानवे निन्यानवे'.split(' ');
  const steps = (n: number) => [page('Steps', `Step | Fixed\nA | ${n}`, 'job')];
  const none = { job: '', notes: '' };
  it('S74: each is a number after a question about pay, and has its value in a table', () => {
    expect([LATIN.length, DEVANAGARI.length]).toEqual([89, 89]);
    for (const [i, word] of [...LATIN, ...DEVANAGARI].entries()) {
      const n = 11 + (i % 89);
      if (word === '-') continue; // "saath" is 60 and "with"
      expect(held('kitna milega?', `${word} se shuru hota hai.`), word).toBe(true);
      expect(held('Tell me more', `Aap ${word} par hain.`, steps(n), none), `${word} = ${n}`).toBe(true);
      expect(held('Tell me more', `Aap ${word} par hain.`, steps(n + 1), none), `${word} is not ${n + 1}`).toBe(false);
    }
  });
  it.each(['Aapke saath team hogi.', 'Sab log basic training karte hain.', 'Kal baat karte hain.', 'Bas itna hi.', 'Ye kaam asaan hai.', 'The team is nice, and the basis is trust.', 'Aap satisfied rahenge.',
    'Assist karna hota hai.', 'Bahar jaana nahi padta.', 'He bats for us.', 'Isase aapko madad milegi.', 'Pass karna hoga.'])('S74: an everyday word is no number: %s', (reply) => {
    expect(held('kitna milega?', reply)).toBe(false);
  });
});
