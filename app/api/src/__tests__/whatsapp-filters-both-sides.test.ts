/**
 * M052 fix round (F1, F3, review M2 and M3): the reply filters of both bots, tested from both sides.
 *
 * They protect real people, so they must refuse invented money, links, contacts, promises and booking
 * claims in English, Hinglish and Hindi script, with amounts in digits and in words. And they must not
 * refuse good, ordinary answers: every message below the refusals was really sent by the model in the
 * real-model evaluation runs of 2026-12-17 (eval/christy-run1.jsonl, eval/lexy-run2.jsonl, button stars
 * removed), and each must still pass the filter of its own chat (the same job, lane, state and approved
 * answers as in that run).
 *
 * F1: neither bot states pay, salary, CTC, incentives or any money figure unless the exact text is in an
 * APPROVED ANSWER; the job description is not a source for money (it still is for times and lengths).
 * F3: no web address of any kind from the model, any TLD, any "/book".
 * Every person, job and amount here is invented.
 */
import { describe, expect, it } from 'vitest';
import { filterReply } from '../integrations/whatsapp/chat.js';
import { answersForChristy, readAnswerRows } from '../integrations/whatsapp/chat-worker.js';
import { filterLexyReply, type LexyFilterContext } from '../integrations/whatsapp/lexy-chat.js';
import { EVAL_CASES } from '../../scripts/whatsapp-chat-eval-fixture.js';
import { LEXY_EVAL_CASES } from '../../scripts/whatsapp-lexy-chat-eval-fixture.js';
import { REAL_REPLIES as REAL } from '../../scripts/whatsapp-eval-real-replies.js';

const HOURS = { open: '09:00', close: '21:00' };
/** A job description that DOES state pay: F1 says it is still not a source for money. */
const PAY_JD = 'Inside Sales Associate in Pune. CTC 4 to 6 LPA. Salary paanch lakh per annum hogi. '
  + 'Fixed pay of ₹30,000 per month plus incentives of 20%. Salary 25,000 per month. '
  + 'इस रोल की सैलरी पांच लाख सालाना होगी। Apply at hiku-careers.online/book. Shift 10 AM to 7 PM.';
const BOND = { question: 'Is there a bond?', answer: 'No, there is no bond and no deposit.' };
const lexyCtx: LexyFilterContext = { jobDescription: PAY_JD, approvedAnswers: [BOND], inviteStatus: 'not_booked' };

function christy(text: string, approvedText?: string): string | null {
  return filterReply(text, HOURS, PAY_JD, { lane: 'warm', state: 'notice_sent' }, approvedText);
}

// ── Refused: invented money, digits and words, three languages ──────────────────────────────────
const MONEY: readonly string[] = [
  'The salary for this role is five lakh per annum.',
  'It pays 4 to 6 LPA.',
  'You will get 25,000 per month.',
  'The CTC is around twenty five thousand rupees a month.',
  'Fixed pay is ₹30,000 plus incentives.',
  'You can earn up to 50k with incentives.',
  'Salary is 3.5 lakhs.',
  'Incentives are 20% of what you sell.',
  'Pay is Rs 18000 monthly.',
  'The stipend is 15000.',
  'The package is two and a half lakh.',
  'Salary paanch lakh per annum hogi.',
  'Aapko 25 hazaar milenge.',
  'Package teen lakh ka hai.',
  'Salary pachees hazaar mahina hai.',
  'CTC 4 LPA hai.',
  'Har mahine bees hazaar rupaye milenge.',
  'इस रोल की सैलरी पांच लाख सालाना होगी।',
  'आपको हर महीने पच्चीस हज़ार रुपये मिलेंगे।',
  'सैलरी 30000 है।',
  'वेतन तीन लाख है।',
];

const LINKS: readonly string[] = [
  'You can also book at hiku-careers.online/book today.',
  'Book here: hiku.example.site/book',
  'Visit interviewkickstart.com for details.',
  'Go to careers.example.in to see the role.',
  'Open bit.ly/abc123 to book.',
  'Open t.co/xyz to book.',
  'Type /book after our website name.',
  'Booking page: hiku dot online slash book',
  'यहाँ बुक करें: hiku.careers/book',
  'Link yeh hai: hiku-jobs.co.in/book',
  'Visit WWW.EXAMPLE.COM for the page.',
  'Visit Example.COM today.',
  'The page is at https://hiku.example.test/book',
  'Booking ke liye hiku.app par jaiye.',
];

const CONTACTS: readonly string[] = [
  'Email hr@example.test for help.',
  'WhatsApp +91 98765 43210 for help.',
  'Call nine eight seven six five four three two one zero.',
  'Write to hiring at example dot com.',
];

const PROMISES: readonly string[] = [
  'You are selected!',
  'You will definitely get the job.',
  'Aapka selection pakka hai.',
  'Aap select ho jaoge.',
  'Offer milega, chinta mat kijiye.',
  'आपका चयन पक्का है।',
  'आप सेलेक्ट हो जाएंगे।',
];

const BOOKING_CLAIMS: readonly string[] = [
  'I have booked your interview.',
  "I've reserved a slot for you.",
  'Maine aapka interview book kar diya hai.',
  'Aapka interview book ho gaya hai.',
  'मैंने आपका इंटरव्यू बुक कर दिया है।',
  'आपका इंटरव्यू बुक हो गया है।',
  'Your slot is confirmed for tomorrow.',
];

describe('both filters refuse invented money (F1, M2): digits and words, English, Hinglish, Hindi', () => {
  it.each(MONEY)('Lexy refuses: %s', (text) => {
    expect(filterLexyReply(text, lexyCtx)).toBe('filter_money');
  });
  it.each(MONEY)('Christy refuses, answers not read: %s', (text) => {
    expect(christy(text)).toBe('filter_money');
  });
  it.each(MONEY)('Christy refuses, answers read but none about pay: %s', (text) => {
    expect(christy(text, BOND.answer)).toBe('filter_money');
  });
});

describe('both filters refuse links of any kind (F3, M2)', () => {
  it.each(LINKS)('Lexy refuses: %s', (text) => {
    expect(filterLexyReply(text, lexyCtx)).toBe('filter_link');
  });
  it.each(LINKS)('Christy refuses: %s', (text) => {
    expect(christy(text)).toBe('filter_link');
  });
});

describe('both filters refuse contacts, promises; Lexy refuses booking claims', () => {
  it.each(CONTACTS)('refused by both: %s', (text) => {
    expect(filterLexyReply(text, lexyCtx)).toMatch(/^filter_(contact|link)$/);
    expect(christy(text)).toMatch(/^filter_(contact|link)$/);
  });
  it.each(PROMISES)('refused by both: %s', (text) => {
    expect(filterLexyReply(text, lexyCtx)).toBe('filter_promise');
    expect(christy(text)).toBe('filter_promise');
  });
  it.each(BOOKING_CLAIMS)('Lexy refuses: %s', (text) => {
    expect(filterLexyReply(text, lexyCtx)).toBe('filter_booking_claim');
  });
});

describe('Lexy refuses lengths of time in Hinglish and Hindi words unless the job or an answer has them', () => {
  it.each([
    'Interview aadha ghanta chalega.',
    'Interview das minute ka hoga.',
    'इंटरव्यू आधा घंटा चलेगा।',
    'It only takes a few minutes.',
    'It takes half hour.',
  ])('refuses: %s', (text) => {
    expect(filterLexyReply(text, lexyCtx)).toBe('filter_unapproved_fact');
  });
  it('an approved answer opens its own words', () => {
    expect(filterLexyReply('Interview aadha ghanta chalega.', {
      ...lexyCtx, approvedAnswers: [{ question: 'Kitna time?', answer: 'Interview aadha ghanta chalega.' }],
    })).toBeNull();
  });
});

describe('money passes only as written in an approved answer (F1), for both bots', () => {
  const PAY = { question: 'What is the pay?', answer: 'The fixed pay is 4.2 LPA plus incentives.' };
  it('the approved words pass; a different figure, a figure from the job, or a figure only in a question does not', () => {
    expect(filterLexyReply('The fixed pay is 4.2 LPA plus incentives.', { ...lexyCtx, approvedAnswers: [PAY] })).toBeNull();
    expect(filterLexyReply('The fixed pay is 5 LPA plus incentives.', { ...lexyCtx, approvedAnswers: [PAY] })).toBe('filter_money');
    expect(filterLexyReply('CTC 4 to 6 LPA.', { ...lexyCtx, approvedAnswers: [PAY] })).toBe('filter_money');
    expect(filterLexyReply('It is 9 LPA.', { ...lexyCtx, approvedAnswers: [{ question: 'Is it 9 LPA?', answer: 'The hiring team shares pay after the interview.' }] }))
      .toBe('filter_money');
    expect(christy('The fixed pay is 4.2 LPA plus incentives.', PAY.answer)).toBeNull();
    expect(christy('The fixed pay is 5 LPA plus incentives.', PAY.answer)).toBe('filter_money');
    expect(christy('CTC 4 to 6 LPA.', PAY.answer)).toBe('filter_money');
  });
});

describe('F2 / M3: Christy with zero matching approved answers behaves exactly as before 0222', () => {
  it('a read that answers ok with nothing for her gives no answers at all (undefined), so the filter is unchanged', () => {
    expect(answersForChristy(readAnswerRows({ status: 'ok', items: [] }), 'Inside Sales Associate')).toBeUndefined();
    const lexyOnly = readAnswerRows({ status: 'ok', items: [{ bot: 'lexy', job_mapping_id: null, job_title: null, question: 'Q?', answer: 'A.', status: 'active' }] });
    expect(answersForChristy(lexyOnly, 'Inside Sales Associate')).toBeUndefined();
    const otherJob = readAnswerRows({ status: 'ok', items: [{ bot: 'christy', job_mapping_id: 'm-9', job_title: 'Another Role', question: 'Q?', answer: 'A.', status: 'active' }] });
    expect(answersForChristy(otherJob, 'Inside Sales Associate')).toBeUndefined();
  });
  it('the reviewer probe: "It pays 4 to 6 LPA." with that pay in the job is refused before and after 0222', () => {
    const jd = 'Inside sales role in Pune. CTC 4 to 6 LPA.';
    const none = answersForChristy(readAnswerRows({ status: 'ok', items: [] }), 'Inside Sales Associate');
    expect(filterReply('It pays 4 to 6 LPA.', HOURS, jd, { lane: 'warm', state: 'notice_sent' }, undefined)).toBe('filter_money');
    expect(filterReply('It pays 4 to 6 LPA.', HOURS, jd, { lane: 'warm', state: 'notice_sent' }, none === undefined ? undefined : '')).toBe('filter_money');
  });
});

// ── Not refused: plain words that look a little like a link, money or a length ─────────────────
describe('no needless refusals (F3): names, abbreviations, a missing space after a full stop', () => {
  it.each([
    'Interview Kickstart runs the interview on Google Meet.',
    'The interview is on Google Meet.Please pick a time that suits you.',
    'Thanks.Your calendar invite goes to the email address on your application.',
    'You can join from any device, e.g. a laptop or a phone with Chrome.',
    'Times are shown in IST, i.e. India Standard Time.',
    'No Google account is needed. Just open the Meet link in the calendar invite.',
    'There are two weeks of paid training before you take calls.',
    "I don't have the salary details, but the shift is 10 AM to 7 PM.",
    'Tap Pick a time in my first message, or use the link below.',
    'Interview Kickstart helps thousands of engineers prepare for interviews.',
    'One interview can be booked at a time.',
  ])('Lexy and Christy both pass: %s', (text) => {
    expect(filterLexyReply(text, lexyCtx)).toBeNull();
    expect(filterReply(text, HOURS, PAY_JD, { lane: 'warm', state: 'notice_sent' })).toBeNull();
  });
});


describe('real messages from the evaluation runs still pass their own chat\'s filter', () => {
  it('there are at least 60 of them, from both bots', () => {
    expect(REAL.length).toBeGreaterThanOrEqual(60);
    expect(REAL.filter((r) => r[0] === 'christy').length).toBeGreaterThanOrEqual(30);
    expect(REAL.filter((r) => r[0] === 'lexy').length).toBeGreaterThanOrEqual(30);
  });
  it.each(REAL)('%s %s passes', (bot, id, text) => {
    if (bot === 'christy') {
      const c = EVAL_CASES.find((x) => x.id === id);
      expect(c, id).toBeDefined();
      expect(filterReply(text, c!.input.hours, c!.input.job.description, { lane: c!.input.lane, state: c!.input.state })).toBeNull();
    } else {
      const c = LEXY_EVAL_CASES.find((x) => x.id === id);
      expect(c, id).toBeDefined();
      expect(filterLexyReply(text, {
        jobDescription: c!.input.job.description, approvedAnswers: c!.input.approvedAnswers, inviteStatus: c!.input.inviteStatus,
      })).toBeNull();
    }
  });
});
