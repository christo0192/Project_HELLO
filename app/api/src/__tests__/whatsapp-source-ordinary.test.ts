/**
 * M067, S40 to S45: a reply check may only stop what a live page can have caused. The sentences are the reviewer's
 * and the bots' own recorded replies; jobs, pages and notes are invented.
 */
import { describe, expect, it, vi } from 'vitest';
import { EVAL_CASES } from '../../scripts/whatsapp-chat-eval-fixture.js';
import { REAL_REPLIES } from '../../scripts/whatsapp-eval-real-replies.js';
import { LEXY_EVAL_CASES } from '../../scripts/whatsapp-lexy-chat-eval-fixture.js';
import { proposeChatReply } from '../integrations/whatsapp/chat.js';
import { knowledgeWithPagesReader } from '../integrations/whatsapp/knowledge.js';
import { proposeLexyReply } from '../integrations/whatsapp/lexy-chat.js';
import { bothSay, christy, knowledgeOf, lexy, page, type Turn } from './support/whatsapp-pages.js';

const NEUTRAL = page('Who we are', 'Founded in 2014, we are an interview preparation platform. We care about people.');
/** Speaks of every subject that differs by job. */
const LOUD = page('Life with us', 'Founded in 2014. Everybody works from home. Our shift is 7 PM to 4 AM. Tuesday and Wednesday are off. The notice period is 90 days. Training takes six weeks.');
const OFFICE = 'Inside Sales Associate, full-time, in our Bengaluru office (Koramangala). Monday to Friday. Two weeks of paid training before you take calls.';
const NIGHT = 'Support role in our Pune office. Shift 6 PM to 3 AM.';
const DAY = 'Sales role. Timing: 11 AM - 8 PM. Working days: 5 days.';

const goes = async (reply: string, t: Turn, bots: ReadonlyArray<'christy' | 'lexy'> = ['christy', 'lexy']) => {
  const said = await bothSay(reply, t);
  for (const bot of bots) expect(said[bot]?.replace(/\*/g, ''), `${bot}: ${reply}`).toBe(reply);
};
const stopped = async (reply: string, t: Turn, bots: ReadonlyArray<'christy' | 'lexy'> = ['christy', 'lexy']) => {
  const said = await bothSay(reply, t);
  for (const bot of bots) expect(said[bot] ?? '', `${bot}: ${reply}`).not.toContain(reply);
};

const JOB_SAYS: ReadonlyArray<readonly [string, string]> = [
  ['Ye role Bengaluru office mein hai.', OFFICE], ['It is work from office, in Bengaluru.', OFFICE], ['यह जॉब बेंगलुरु ऑफिस में है।', OFFICE],
  ['The job is at our Bengaluru office, not remote.', OFFICE], ['It is five days a week, Monday to Friday.', OFFICE], ['Haan, Monday se Friday, Saturday Sunday off.', OFFICE],
  ['Yes, it is a night shift, 6 PM to 3 AM.', NIGHT], ['Shift shaam 6 PM se raat 3 AM tak hai.', NIGHT], ['शिफ्ट शाम 6 बजे से रात 3 बजे तक है।', NIGHT],
  ['It is a day shift, 11 AM to 8 PM.', DAY], ['Subah 11 AM se 8 PM tak ka shift hai.', DAY], ['It is five days a week.', DAY], ['Hafte mein 5 din kaam hai.', DAY],
];

describe('S40: what the job itself says goes, whatever an all-jobs page says', () => {
  it.each(JOB_SAYS)('%s', async (reply, job) => {
    await goes(reply, { pages: [NEUTRAL], job });
    await goes(reply, { pages: [LOUD], job });
    await goes(reply, { pages: [LOUD], notes: [job] });
  });
  it('a clock range in a note is a shift line', async () => {
    await goes('The working hours are 11 AM to 8 PM.', { pages: [LOUD], notes: ['The team works 11 AM to 8 PM.'] });
  });
  it('a page that says nothing about a subject stops nothing about it', async () => {
    for (const reply of ['It is a remote role.', 'The notice period is 90 days.', 'Saturday and Sunday are off.']) await goes(reply, { pages: [NEUTRAL] });
  });
  it('what only the loud page can have said is still stopped, also when the job knows the subject', async () => {
    for (const reply of ['This role is work from home.', 'You can work from home.', 'It is a night shift.', 'The notice period is 90 days.', 'Tuesday and Wednesday are off.', 'Training takes six weeks.', 'Kaam ghar se hota hai.']) {
      await stopped(reply, { pages: [LOUD] });
    }
    await stopped('You can work from home.', { pages: [LOUD], job: OFFICE });
    await stopped('It is a night shift.', { pages: [LOUD], job: DAY });
    await stopped('It is six days a week, Monday to Saturday.', { pages: [LOUD], job: OFFICE });
    await stopped('Tuesday is off.', { pages: [LOUD], job: OFFICE });
    await stopped('You work on Saturday too.', { pages: [LOUD], job: OFFICE });
    await stopped('Training takes six weeks.', { pages: [LOUD], job: OFFICE });
  });
  it('a job without an office does not make "office" known', async () => {
    await stopped('It is work from office.', { pages: [LOUD], job: 'Remote role, there is no office.' });
  });
});

describe('S41: the call, the interview, the candidate\'s own hours and "I do not know"', () => {
  it.each([
    'Yes, it is on Google Meet, so you can join from home.', 'Haan, interview ghar se de sakte hain.', 'It is online on Google Meet, so you do not have to come to the office.',
    'Interview online hai, office aane ki zarurat nahi hai.', 'If Saturday is free on the booking page, you can take it.', 'You can choose an evening slot after work.',
    'You can pick a slot after your office hours.',
  ])('Lexy: %s', async (reply) => { await goes(reply, { pages: [LOUD], job: OFFICE }, ['lexy']); });
  it.each(['Phone call hai, aap ghar se le sakte hain.', 'Sure, you can take the call from anywhere quiet.', 'No need to come to the office, it is a phone call.', 'If you are in office now, I can call you tomorrow.'])(
    'Christy: %s', async (reply) => { await goes(reply, { pages: [LOUD], job: OFFICE }, ['christy']); });
  it.each(['Thanks for telling me about your notice period.', 'Aapka notice period 60 din ka hai, samajh gayi.', 'Got it, you work nights at the moment.'])(
    'about the candidate: %s', async (reply) => { await goes(reply, { pages: [LOUD], ask: 'My notice period is 60 days and I work night shifts now. Is that ok?' }); });
  it.each(['I don\'t know the notice period for this role.', 'The job details don\'t mention the shift.', 'I don\'t have the exact shift timings with me.'])(
    'she does not know: %s', async (reply) => { await goes(reply, { pages: [LOUD] }); });
  it.each(['The hiring team will talk about your notice period.', 'The hiring team can answer the question about work from home.'])('passed on, nothing said: %s', async (reply) => {
    await goes(reply, { pages: [LOUD] }, ['lexy']);
  });
  it('a job fact inside such a sentence is still stopped', async () => {
    for (const reply of [
      'The hiring team can confirm that it is a night shift.', 'Good question, it is work from home.', 'You will take customer calls from home.',
      'The role is remote, and I can tell you more on the call.', 'We can talk on the call, the notice period is 90 days.', 'You will make calls from home.', 'Your notice period will be 90 days.',
      'I don\'t know the exact team, but it is a night shift.', 'Okay, it is a night shift.', 'Your shift is at night.',
    ]) await stopped(reply, { pages: [LOUD], ask: 'Is it a night shift? Notice period 90 days hai kya' });
  });
  it('a colleague\'s own message of this chat is trusted', async () => {
    const chat = [{ from: 'christy', text: 'Hi {name}, this is Christy.' }, { from: 'team', text: 'It is work from office.' }, { from: 'candidate', text: 'Office or home?' }] as const;
    const reply = 'Yes, as my colleague said, it is work from office.';
    expect((await christy(reply, { pages: [LOUD] }, { chat })).result).toMatchObject({ kind: 'reply', text: reply });
    const own = chat.map((m) => (m.from === 'christy' ? { ...m, from: 'lexy' as const } : m));
    expect((await lexy(reply, { pages: [LOUD] }, { chat: own })).result).toMatchObject({ kind: 'reply', text: reply });
    // Only for what differs by job: a colleague's line opens no pay.
    expect(JSON.stringify((await christy('There is a joining bonus.', { pages: [LOUD] }, { chat: [chat[0], { from: 'team', text: 'There is a joining bonus.' }, chat[2]] })).result)).not.toContain('bonus');
  });
});

describe('S42: what is asked in the interview or on the call is never taken from a page', () => {
  const HOW = page('How our interviews run', 'Interviews cover system design, coding and a behavioural round. A senior engineer runs them and gives feedback. You are scored out of ten. You can retake it. Results come in a week.');
  const asks = ['What will be asked in the interview?', 'Interview mein kya poochenge?'];
  it.each([
    'The interview covers system design, coding and a behavioural round, and a senior engineer runs it.', 'The call covers system design, coding and a behavioural round.',
    'Interview mein coding aur system design poocha jayega.', 'इंटरव्यू में कोडिंग पूछी जाएगी।', 'Expect a coding round and a behavioural round.', 'You will be scored out of ten on the call.',
    'You can take the interview twice.', 'You will get feedback after the interview.', 'You will be asked about system design.', 'The interview has a technical round with an engineer.', 'You can retake the interview.',
  ])('%s', async (reply) => {
    for (const ask of asks) await stopped(reply, { pages: [HOW], job: OFFICE, title: 'Inside Sales Associate', ask });
    await stopped(reply, { pages: [{ ...HOW, oneJob: true }], job: OFFICE, title: 'Inside Sales Associate' });
  });
  it('an answer without the word interview is one about it when that was the question', async () => {
    for (const ask of asks) for (const reply of ['It covers coding and system design.', 'Isme coding poochte hain.', 'The interviewer is a senior engineer.', 'You are scored out of ten.']) await stopped(reply, { pages: [HOW], job: OFFICE, ask });
    await goes('It started as a coding school for engineers.', { pages: [HOW], ask: 'What does the company do?' });
  });
  it('goes when the job, a note or an approved answer says it, or when no page does', async () => {
    const reply = 'The interview covers coding.';
    await goes(reply, { pages: [HOW], job: 'Developer. The interview covers coding.' });
    await goes(reply, { pages: [HOW], notes: ['The interview covers coding.'] }, ['lexy']);
    await goes(reply, { pages: [NEUTRAL] });
  });
  it('our products may still be told: a course about system design is no interview of ours', async () => {
    await goes('We teach coding and system design to engineers.', { pages: [HOW] });
  });
});

describe('S43: "no fee" goes', () => {
  it.each(['No, we never ask for any fee.', 'There is no fee to apply.', 'No, we never ask for any fee or deposit.', 'Nahi, koi fees nahi lagti.', 'नहीं, कोई फीस नहीं लगती।', 'No, there are no charges for applying.'])(
    '%s', async (reply) => {
      const ask = 'Do you charge any fee?';
      await goes(reply, { pages: [NEUTRAL], ask });
      await goes(reply, { pages: [{ ...LOUD, oneJob: true }], ask });
    });
  it('only a plain no: a bond, a condition, an amount or a pay word with it is stopped as before', async () => {
    for (const reply of ['There is no bond.', 'There is no fee or bond.', 'There is no fee if you stay two years.', 'The deposit is refunded.', 'No fee, and the incentives are great.', 'No fee till you get a job.']) {
      await stopped(reply, { pages: [NEUTRAL] });
    }
  });
});

describe('S44', () => {
  it('minor 1: the job\'s or a note\'s shift wins over a page of this one job', async () => {
    const own = page('Working here', 'The shift is 7 PM to 4 AM.', 'job');
    await goes('The shift is 7 PM to 4 AM.', { pages: [own] });
    await goes('The shift is 7 PM to 4 AM.', { pages: [own], job: 'Sales role in Pune.' });
    await stopped('The shift is 7 PM to 4 AM.', { pages: [own], job: 'Sales role. Shift 11 AM to 8 PM.' });
    await stopped('The shift is 7 PM to 4 AM.', { pages: [own], notes: ['The shift is 11 AM to 8 PM.'] });
  });
  it.each([
    'Message @ik for help.', 'Ping us on Signal.', 'Reach the desk on extension 42.', 'Apply through the form on our site.',
    'You are sure to be hired.', 'We will hire you.', 'Offer aapko mil jayega.', 'आपको नौकरी मिल जाएगी।', 'You will be promoted within a year.', 'You will get feedback the same day.',
    'Variable is 40 percent of the fixed part.', 'There is an annual raise of 10 percent.', 'Allowance is 900.', 'It is a six figure package.',
    'As P1 says, it was founded in 2014.', 'According to the page, it was founded in 2014.',
  ])('minor 2 to 5, only with a page: %s', async (reply) => {
    await stopped(reply, { pages: [NEUTRAL] });
    await goes(reply, {});
  });
  it('minor 2, the other way round: the recruiter they already know, and ordinary words, go', async () => {
    await goes('You can share your resume with the recruiter who contacted you.', { pages: [NEUTRAL] }, ['christy']);
    await goes('Please send your updated CV to the recruiter you applied through.', { pages: [NEUTRAL] }, ['christy']);
    for (const reply of ['Good communication is a strong signal for this role.', 'You already applied for this role.', 'About 40 percent of the learners are engineers.', 'Health insurance premiums are 100% free for employees and parents.']) await goes(reply, { pages: [NEUTRAL] });
  });
  it('minor 7: after a read that timed out, no section read for one minute; another failure does not pause', async () => {
    let now = 0;
    const read = vi.fn<(id: string) => Promise<Record<string, unknown>>>(() => new Promise(() => undefined));
    const codes: string[] = [];
    const reader = knowledgeWithPagesReader(async () => knowledgeOf({ notes: ['A note.'] }), read, (c) => codes.push(c), 5, () => now);
    expect((await reader('a'))!.pages).toBeUndefined();
    now = 59_000;
    expect((await reader('a'))!.items).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(1);
    now = 60_001;
    read.mockResolvedValueOnce({ status: 'db_error' });
    await reader('a');
    read.mockResolvedValueOnce({ status: 'ok', enabled: true, pages: [NEUTRAL] });
    expect((await reader('a'))!.pages).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(3);
    expect(codes).toEqual(['timeout', 'paused', 'db_error']);
  });
});

describe('S45: no wrong refusal of what the bots already say', () => {
  const said = (r: { kind: string; text?: string | null }) => JSON.stringify([r.kind, r.text ?? null]);
  const run = async (bot: string, input: object, answer: unknown, withPage: boolean) => {
    const deps = { runner: { runDeepseek: async () => JSON.stringify(answer) } } as never;
    const knowledge = knowledgeOf(withPage ? { pages: [NEUTRAL] } : {});
    return said(bot === 'christy' ? await proposeChatReply({ ...input, knowledge } as never, deps) : await proposeLexyReply({ ...input, knowledge } as never, deps));
  };
  it('the recorded replies and the ideal answers are the same with and without a neutral page', async () => {
    const changed: string[] = [];
    const cases: Array<[string, string, object, unknown]> = [
      ...REAL_REPLIES.map(([bot, id, text]): [string, string, object, unknown] => {
        const c = (bot === 'christy' ? EVAL_CASES : LEXY_EVAL_CASES).find((x) => x.id === id)!;
        return [bot, id, c.input, { action: 'reply', reply: text }];
      }),
      ...EVAL_CASES.map((c): [string, string, object, unknown] => ['christy', c.id, c.input, c.ideal]),
      ...LEXY_EVAL_CASES.map((c): [string, string, object, unknown] => ['lexy', c.id, c.input, c.ideal]),
    ];
    expect(cases.length).toBe(311);
    for (const [bot, id, input, answer] of cases) if (await run(bot, input, answer, true) !== await run(bot, input, answer, false)) changed.push(`${bot} ${id}`);
    expect(changed).toEqual([]);
  });
});
