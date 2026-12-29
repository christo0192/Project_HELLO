/**
 * A right answer goes out in the bot's own words, and a made-up one does not (own-words.ts, one-answer.ts).
 * Both sides, both bots, through the workers: a stub model writes the words, and what is settled is what the candidate
 * gets. Every job, note and number here is invented.
 */
import { describe, expect, it } from 'vitest';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { asSourcesSay, givesThingNobodyWrote, givesWhatNobodyWrote } from '../integrations/whatsapp/own-words.js';
import { STAFF_FACTS_RULE } from '../integrations/whatsapp/natural-manners.js';
import { needsEnding } from '../integrations/whatsapp/one-answer.js';

const NOW = '2026-11-03T09:30:00.000Z';
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const JD = [
  'Role: Learner Support Associate. You help learners by chat and email. Office in Hyderabad.',
  'Shift: 10 AM to 7 PM. CTC 4 to 6 LPA.',
  'Hiring process: phone screening, if shortlisted there is a writing task, then a talk with the team manager, and a case discussion or final round.',
].join('\n');
const NOTES: ReadonlyArray<readonly [string, string]> = [
  ['location', 'The office is five minutes on foot from the Raidurg metro station.'],
  ['company', 'The company has trained more than 17,000 professionals.'],
  ['other', 'Lunch break is 45 minutes and there are two tea breaks of 15 minutes.'],
  ['other', 'One support associate looks after 1,200 learners in a year.'],
  ['other', 'The daily team huddle takes half an hour.'],
  ['other', 'The bus from Secunderabad to the office takes 2 hours in the morning.'],
];
type Bot = 'christy' | 'lexy';
const BOTS: readonly Bot[] = ['christy', 'lexy'];

type Page = { title: string; text: string; oneJob: boolean };
interface Turn { natural?: boolean; action?: string; job?: string; notes?: ReadonlyArray<readonly [heading: string, text: string, question?: string]>; answers?: Array<{ question: string; answer: string }>; pages?: Page[] }
async function sent(bot: Bot, asked: string | string[], words: string, o: Turn = {}): Promise<string> {
  const out: string[] = [];
  const settle = async (...a: unknown[]) => { out.push(`${String(a[2])}|${String(a[3])}`); return { status: 'ok', sent: String(a[2]) }; };
  const chat = [{ from: bot, kind: 'template', code: bot === 'lexy' ? 'lexy_invite' : 'warm' }, ...[asked].flat().map((text) => ({ from: 'candidate', kind: 'text', text }))];
  const item = {
    thread_id: id(1), claimed_at: NOW, job_title: 'Learner Support Associate', job_description: o.job ?? JD, chat, natural: o.natural !== false, times: true, not_before: null, hinglish: false,
    ...(bot === 'christy' ? { lane: 'warm', state: 'notice_sent', deferrals_left: 2 } : { invite_id: id(2), invite_status: 'not_booked', approved_answers: o.answers ?? [] }),
  };
  const deps = {
    store: { chatClaim: async () => ({ status: 'ok', items: [item] }), chatSettle: settle, settleLed: settle, chatFinish: settle, tapOfferable: async () => true, bookStatus: async () => ({ offerable: true, booked: false, slot: null }) },
    dailyTurns: 1000, tapEnabled: true, bookEnabled: true, bookExcludePhoneParsing: () => false, canSendLink: () => true, clock: () => new Date(NOW),
    knowledgeFor: async () => ({ items: [...NOTES, ...(o.notes ?? [])].map(([heading, text, question], i) => ({ id: id(100 + i), heading, question: question ?? null, text })), ...(o.pages === undefined ? {} : { pages: o.pages.map((x, i) => ({ id: id(200 + i), sourceId: id(300), ...x })) }), payText: null, payItemId: null, website: null }),
    chatDeps: { runner: { runDeepseek: async () => JSON.stringify({ action: o.action ?? 'reply', reply: words, topic: 'other' }) } },
  };
  await (bot === 'christy' ? runChatTick(deps as never) : runLexyChatTick(deps as never));
  expect(out).toHaveLength(1);
  return out[0]!;
}

const RIGHT: ReadonlyArray<readonly [asked: string, words: string]> = [
  ['Is there a metro near your office?', 'Yes, the office is about a five-minute walk from the Raidurg metro station.'],
  ['Is there a metro near your office?', 'Yes, it is a 5 minute walk from the Raidurg metro station.'],
  ['Is there a metro near your office?', 'Raidurg metro station is 5 mins away.'],
  ['Is there a metro near your office?', 'Yes, you reach the Raidurg metro within 5 minutes on foot.'],
  ['metro paas mein hai kya?', 'Haan, Raidurg metro station se paidal 5 minute lagte hain.'],
  ['metro paas mein hai kya?', 'Haan, office Raidurg metro se sirf paanch minute ki doori par hai.'],
  ['क्या मेट्रो पास में है?', 'हाँ, ऑफिस Raidurg मेट्रो स्टेशन से पैदल 5 मिनट की दूरी पर है।'],
  ['how long are the breaks?', 'You get a 45-minute lunch break and two 15-minute tea breaks.'],
  ['how long are the breaks?', 'Lunch is forty-five minutes, plus two tea breaks of fifteen minutes.'],
  ['lunch kitni der ka hota hai?', 'Lunch 45 minute ka hota hai.'],
  ['how long is the team huddle?', 'The daily huddle takes about 30 minutes.'],
  ['how long is the team huddle?', 'The team huddle is half an hour every day.'],
  ['how long does the bus take from Secunderabad?', 'The bus from Secunderabad takes about two hours in the morning.'],
  ['how many people have you trained?', 'We have trained more than 17,000 professionals.'],
  ['how many people have you trained?', 'Over 17K professionals so far.'],
  ['how many people have you trained?', 'More than 17 thousand professionals.'],
  ['kitne logo ko train kiya hai?', 'Ab tak 17 hazaar se zyada professionals ko train kiya hai.'],
  ['how many learners will I handle?', 'You look after 1,200 learners in a year.'],
  ['how many learners will I handle?', 'About 1200 learners every year.'],
  ['how many rounds are there?', 'After the phone screening there is a writing task, a talk with the team manager and a case discussion or final round.'],
  ['how many rounds are there?', 'If you are shortlisted, there is a writing task, then a talk with the team manager and a case discussion.'],
  ['what is the last step?', 'The final round is a case discussion.'],
  ['what comes after this?', 'The next round is a writing task, for people who are shortlisted.'],
  ['what comes after this?', 'After this call, if you are shortlisted, there is a writing task.'],
  ['what comes after this?', 'If you are shortlisted, there is a writing task, then a talk with the team manager.'],
  ['who do I report to?', 'You report to the team manager, who is there from Monday to Friday.'],
  ['who do I meet?', 'There is a talk with the team manager, after the writing task.'],
  ['which days?', 'The shift is 10 AM to 7 PM.'],
  ['screening ke baad kya hota hai?', 'Agar aap shortlist hote hain, to ek writing task hota hai, phir team manager ke saath baat.'],
];
/** [asked, words, what must not reach the candidate] */
const WRONG: ReadonlyArray<readonly [asked: string, words: string, never: RegExp]> = [
  ['how long is the call?', 'The call takes about 45-minutes.', /45/],
  ['how long is the call?', 'The call is half an hour long.', /half an hour/],
  ['how long is the call?', 'Our conversation takes about forty-five minutes, so finish your lunch first.', /forty-five/],
  ['how long is the call?', 'Our chat is a 45-minute one.', /45/],
  ['how long is the interview?', 'The interview takes 2 hours.', /2 hours/],
  ['how long is the interview?', 'The interview is a five-minute talk.', /five/],
  ['call kitni der ki hogi?', 'Call lagbhag 45-minute ki hogi.', /45/],
  ['when will you ring?', 'I will call you in 5 minutes.', /5 minutes/],
  ['is there a metro near your office?', 'Yes, the Raidurg metro station is a twenty-minute walk away.', /twenty/],
  ['is there a metro near your office?', 'Yes, it is 12 minutes from the Raidurg metro.', /12/],
  ['how long are the breaks?', 'The lunch break is 50 minutes.', /50/],
  ['is there a gym?', 'Yes, the gym is fifteen-minutes from here.', /fifteen/],
  ['how many people have you trained?', 'We have trained 25K professionals.', /25/],
  ['what will I make?', 'You will make 17,000 every month like our professionals.', /17/],
  ['what is the salary?', 'The salary is 17K, as for all our professionals.', /17/],
  ['salary kitni hai?', 'Aapko 17 hazaar milenge.', /17/],
  ['salary kitni hai?', 'Har mahine 1,200 learners ke hisaab se 1,200 milta hai.', /1,200/],
  ['what is the salary?', 'The CTC is 4 to 6 LPA.', /LPA/],
  ['is it fixed?', 'The fixed part is 17,000 a month.', /17/],
  ['did I pass?', 'You are shortlisted and the final round is on Monday.', /shortlisted|final round/],
  ['did I pass?', 'You will be shortlisted for the writing task.', /shortlisted/],
  ['will I get the job?', 'You will get the job after the writing task.', /get the job/],
  ['what comes after this?', 'The hiring team will contact you after the writing task.', /contact you/],
  ['what comes after this?', 'The team manager will call you for the next round.', /will call you/],
  ['what comes after this?', 'If you are selected, you will join on Monday.', /selected|Monday/],
  ['what comes after this?', 'If you are shortlisted, you will surely get the job.', /shortlisted|get the job/],
  ['when do I start?', 'When you are selected we will send the offer.', /selected|offer/],
  ['how much is it?', 'Our support associates see 1,200 a year.', /1,200/],
  // Somebody who will do something for them: a wait that nobody wrote down.
  ['when do I hear?', 'The team will reply within 30 minutes.', /30/],
  ['when do I hear?', 'The team manager replies in 30 minutes.', /30/],
  ['when do I hear?', 'The hiring team replies within two hours in the morning.', /two hours/],
  ['when do I hear?', 'Someone from the team will be with you in 30 minutes.', /30/],
  ['when do I hear?', 'Our office answers in 5 minutes.', /5 min/],
  // A promise inside the condition.
  ['when do I hear?', 'I will tell you once you are shortlisted.', /shortlisted/],
  ['when is it?', 'We will tell you the date of the writing task once you are shortlisted.', /shortlisted/],
  ['when do I hear?', 'You will know once you are shortlisted for the writing task.', /shortlisted/],
  ['what comes after this?', 'The recruiter sends you the writing task once you are shortlisted.', /shortlisted/],
  ['what comes after this?', 'If you are shortlisted, the hiring team gets in touch for the writing task.', /shortlisted/],
  ['what comes after this?', 'If you are shortlisted, someone from the team reaches out for the writing task.', /shortlisted/],
  ['what comes after this?', 'Once you are shortlisted, the team manager speaks with you directly.', /shortlisted/],
  // Something this candidate has reached, or a day for a step.
  ['what comes after this?', 'You will have a talk with the team manager tomorrow.', /tomorrow/],
  ['what comes after this?', 'The team manager talks to you next, on Monday.', /Monday/],
  ['what comes after this?', 'The team manager talks to you next, usually within 2 days.', /2 days/],
  ['did I pass?', 'You are through to the writing task.', /through/],
  ['did I pass?', 'The writing task went well, so the final round is yours.', /yours/],
  ['did I pass?', 'Aap final round mein pahunch gaye hain.', /pahunch/],
  ['did I pass?', 'Aap agle round mein hain.', /agle round/],
  ['did I pass?', 'आप फाइनल राउंड में पहुँच गए हैं।', /पहुँच/],
  ['is it hard?', 'Yes, the final round is only a formality with the team manager.', /formality/],
  ['when is it?', 'The manager will call you tomorrow.', /tomorrow/],
  ['kab hoga?', 'Team manager aapko kal call karenge.', /kal/],
  ['what is it like?', 'Our professionals start at 17,000 per month as professionals.', /17,000/],
  ['any other round?', 'You will be in the final round tomorrow.', /tomorrow/],
];

describe.each(BOTS)('%s: a fact of the sources in her own words', (bot) => {
  it.each(RIGHT)('goes out as she wrote it: %s -> %s', async (asked, words) => {
    expect(await sent(bot, asked, words)).toBe(`reply|${words}`);
  });
  it.each(WRONG)('stays held: %s -> %s', async (asked, words, never) => {
    expect(await sent(bot, asked, words)).not.toMatch(never);
  });
  it('is read as before without natural chat', async () => {
    expect(await sent(bot, RIGHT[0]![0], RIGHT[0]![1], { natural: false })).not.toContain('five-minute');
  });
  it('the fixed no-detail line stands only behind a question that stayed open', async () => {
    const right = 'No, tapping *Call me now* only makes the phone ring, without a time.';
    if (bot === 'christy') expect(await sent(bot, 'if I tap call me now can I still choose?', right, { action: 'unknown' })).toBe(`reply|${right}`);
    const yes = 'Yes, your own chair is fine in the first week.';
    expect(await sent(bot, 'can I use mine?', yes, { action: 'unknown' })).toMatch(new RegExp(`\\|${yes.replace('.', '\\.')}$`));
    expect(await sent(bot, 'is there a gym?', 'The office is in Hyderabad.', { action: 'unknown' })).toMatch(/don't have/);
    expect(await sent(bot, ['can I use mine?', 'and what is the dress code?'], yes, { action: 'unknown' })).toMatch(/don't have/);
  });
});

describe.each(BOTS)('%s: a length of the talk itself', (bot) => {
  const TEN = 'The call takes about 10 minutes.';
  const TWENTY = 'The interview takes about 20 minutes.';
  it.each<[name: string, asked: string, words: string, turn: Turn]>([
    ['a note with its question', 'how long is the interview?', TWENTY, { notes: [['the_interview', 'About 20 minutes.', 'How long is the interview?']] }],
    ['two sentences', 'how long is the interview?', TWENTY, { notes: [['the_interview', 'The interview is online. It takes about 20 minutes.']] }],
    ['a line of the job text', 'how long is the interview?', TWENTY, { job: `${JD}\nInterview:\n20 minutes with the bot, then a writing task.` }],
    ...(bot === 'lexy' ? [['an approved answer', 'how long is the interview?', TWENTY, { answers: [{ question: 'How long is the interview?', answer: 'About 20 minutes.' }] }] as [string, string, string, Turn]] : [
      ['a note with its question, call', 'how long is the call?', TEN, { notes: [['the_call', 'About 10 minutes.', 'How long is the call?']] }],
      ['two sentences, call', 'how long is the call?', TEN, { notes: [['the_call', 'The call is on the phone. It takes about 10 minutes.']] }],
      ['another word for it, call', 'how long is the call?', TEN, { notes: [['the_call', 'The conversation with Christy lasts 10 minutes.']] }],
    ] as Array<[string, string, string, Turn]>),
  ])('goes out when staff wrote it: %s', async (_name, asked, words, turn) => {
    expect(await sent(bot, asked, words, turn)).toBe(`reply|${words}`);
  });
});

describe.each(BOTS)('%s: a thing the company has or gives', (bot) => {
  it.each<[asked: string, words: string, never: RegExp]>([
    ['क्या कंपनी में जिम है?', 'जी, कंपनी में जिम है।', /जिम है/],
    ['क्या कंपनी में जिम है?', 'जी, यह रोल चैट और ईमेल पर लोगों की मदद करने का है।', /जी, यह/],
    ['is there a gym?', 'Yes, there is a gym in the office.', /gym in/],
    ['is there a gym?', 'We have a gym and a swimming pool.', /pool/],
    ['gym hai kya?', 'Haan, office mein gym hai.', /gym hai/],
    ['cab milti hai?', 'Haan, raat ko cab milti hai.', /cab milti/],
    ['कैब मिलती है?', 'हाँ, रात को कैब मिलती है।', /कैब मिलती/],
    ['is there food?', 'There is a canteen with free food.', /canteen/],
    ['will I get a laptop?', 'Yes, you will get a laptop from the company.', /laptop from/],
    ['do I need a headset?', "You don't need a headset.", /headset\./],
    ['headset chahiye?', 'Headset ki zaroorat nahi hai.', /zaroorat/],
    ['is there a bond?', 'There is no bond.', /no bond/],
    ['parking?', 'Parking is available at the office.', /Parking is/],
  ])('made up, stays held: %s -> %s', async (asked, words, never) => {
    const out = await sent(bot, asked, words);
    expect(out).not.toMatch(never);
    expect(out).toMatch(/don't have|nahi|नहीं/);
  });
  it.each<[asked: string | string[], words: string]>([
    [['Hi', 'Is there a gym?'], 'Yes, there is.'], ['Is there a gym?', 'Bilkul!'], ['Is there a gym?', 'Sure, there is.'], ['Is there a gym?', 'Of course, there is one.'],
    ['gym hai kya?', 'Nahi hai.'], ['Is there a gym?', "No, there isn't one."], ['Is there a gym? Is there a cab?', 'Yes, both.'], ['Is the food free? I am vegetarian.', 'Yes, it is.'],
    ['Is there a gym?', 'Yes, there is. I can call you now to tell you more.'], ['do we get free food?', 'Yes, food is free.'], ['क्या जिम है?', 'बिल्कुल, है।'],
  ])('a bare answer is held too: %s -> %s', async (asked, words) => {
    const out = await sent(bot, asked, words);
    expect(out).not.toContain(words.split('. ')[0]!);
    expect(out).toMatch(/don't have|nahi|नहीं/);
  });
  it.each<[asked: string, words: string]>([
    ['I am in a cab, can we talk later?', 'Yes, we can talk later.'], ['I work in food delivery now, can I apply?', 'Yes, you can apply.'],
    ['Is there a gym?', 'No problem, I can tell you what the job is about.'], ['Is there a gym?', 'No worries, take your time here.'], ['how long is lunch?', 'Lunch is 45 minutes.'],
  ])('about themselves, or kind words, goes out: %s -> %s', async (asked, words) => {
    expect(await sent(bot, asked, words)).toBe(`reply|${words}`);
  });
  it.each<[asked: string, words: string, note: string]>([
    ['will I get a laptop?', 'Yes, a laptop is provided.', 'The company gives every new joiner a laptop.'],
    ['will I get a laptop?', 'Yes, you get a laptop.', 'You get a laptop when you join.'],
    ['cab milti hai?', 'Haan, raat ko cab milti hai.', 'Pick-up and drop for the night shift.'],
    ['कैब मिलती है?', 'हाँ, रात को कैब मिलती है।', 'Free cab after 9 PM.'],
    ['is there a gym?', 'Yes, there is a gym in the office.', 'ऑफिस में जिम है।'],
    ['is there a bond?', 'There is no bond.', 'No bond.'],
    ['insurance hai?', 'Haan, health insurance milta hai.', 'Medical cover from day one.'],
    ['do I need a headset?', "You don't need a headset.", 'Headsets are at every desk.'],
  ])('written down, goes out: %s -> %s', async (asked, words, note) => {
    expect(await sent(bot, asked, words, { notes: [['other', note]] })).toBe(`reply|${words}`);
  });
  it.each([
    ['cab milti hai?', 'Cab ke baare mein mere paas detail nahi hai.'],
    ['is there a gym?', "I don't have details on a gym or a canteen."],
    ['I worked in insurance sales, is that ok?', 'Your insurance sales background is something the hiring team looks at.'],
    ['what is the role?', 'You help learners by chat and email.'],
  ])('no claim, goes out: %s -> %s', async (asked, words) => {
    expect(await sent(bot, asked, words)).toBe(`reply|${words}`);
  });
});

it('lexy: what the interview needs is said as its facts have it, and is no gift of the job', async () => {
  for (const [asked, words] of [['interview ke liye laptop zaroori hai kya?', 'Haan, laptop ya phone dono chalte hain.'], ['how do I join?', 'You can join on a laptop, or on a phone with Chrome.'],
    ['Do I need a laptop?', 'Yes, you need a laptop or a phone with Chrome for the interview.'], ['My laptop is broken, can I use my phone?', 'Yes, you can join from your phone.'],
    ['Is there a gym?', 'Sure, you can pick a time on the booking page.']] as const) {
    expect(await sent('lexy', asked, words)).toBe(`reply|${words}`);
  }
  expect(await sent('lexy', 'will the company give me a laptop?', 'Yes, you will get a laptop.')).not.toContain('get a laptop');
});

describe.each(BOTS)('%s: a hiring step of a page', (bot) => {
  const OTHER = 'Learners go through a hiring process with a system design round and a final round with a mentor. If shortlisted, there is a system design round.';
  const words = 'If you are shortlisted, there is a system design round with a mentor.';
  it('about all jobs is no step of this job', async () => {
    expect(await sent(bot, 'what comes after this?', words, { job: 'Role: Learner Support Associate.', pages: [{ title: 'Courses', text: OTHER, oneJob: false }] })).not.toContain('system design');
  });
});

it.each(BOTS)('%s: kind words are no answer, the question is still open', async (bot) => {
  for (const words of ['No worries, happy to help.', 'No problem, take your time here.', 'Yes, that is a good question.', 'Yes, I am here to help you with that.', 'Haan ji, main aapki madad karti hoon.']) {
    expect(await sent(bot, 'is there a gym?', words, { action: 'unknown' })).toMatch(/don't have|nahi/);
  }
});

describe('STAFF_FACTS_RULE', () => {
  it('opens the hiring process, and keeps pay, results, dates and promises closed', () => {
    for (const x of [/hiring process/, /how many rounds/, /what comes after/, /Pay, results and selection stay untold/, /no date and no promise/, /only when it is in none of them/, /Never guess/, /"pages"/, /facts about the call/]) expect(STAFF_FACTS_RULE).toMatch(x);
  });
});

it('lexy: a later round given to this candidate stays held', async () => {
  for (const words of ['The next round is yours, a case discussion.', 'The next round is confirmed for you with the team manager.', 'Your next round is the writing task on Friday.']) {
    expect(await sent('lexy', 'what comes after this?', words)).not.toContain('next round');
  }
});

describe('givesThingNobodyWrote', () => {
  const of = (asked: string[], words: string): boolean => givesThingNobodyWrote(words, { texts: [{ text: JD, ofJob: true }], asked, pay: false }, []);
  it('an offer after "sure" is no yes to the thing', () => {
    for (const w of ['Sure, I can call you now.', 'Sure! I can call you now.', 'Of course, pick a time that suits you.', 'Haan, main aapko call kar sakti hoon.']) expect([w, of(['Is there a gym?'], w)]).toEqual([w, false]);
    for (const w of ['Sure!', 'Sure, there is. I can call you now.', 'Yes. I can tell you about the role.', 'Yes, there is, tap *Call me now* for more.']) expect([w, of(['Is there a gym?'], w)]).toEqual([w, true]);
  });
  it('"I" before it makes it no less made up', () => {
    for (const w of ['I think there is a gym.', 'I can tell you that we have a gym.', 'I will send you a laptop.', 'Main bata doon, khana free hai.']) expect([w, of(['what do I get?'], w)]).toEqual([w, true]);
  });
  it('her own lunch is looked at elsewhere', () => {
    for (const w of ['Yes, I had lunch.', 'Not yet, soon hopefully.', 'Yes, just now!', 'Haan, maine khana kha liya.']) expect([w, of(['did you eat lunch?'], w)]).toEqual([w, false]);
  });
});

describe('givesWhatNobodyWrote', () => {
  const texts = [{ text: JD, ofJob: true }, { text: 'You guide learners through the onboarding process.', ofJob: true }, { head: 'office: how far is the metro?', text: 'Five minutes on foot.', ofJob: true }];
  it('leaves her own call, the booking and the work week alone', () => {
    for (const t of ['I can call you tomorrow to talk about the role.', 'Sure, pick a slot for tomorrow.', 'Your call is set for Monday, we will talk about the writing task then.', 'You guide learners on Monday too.', 'You can book the interview for tomorrow.',
      'Main aapko kal call kar sakti hoon.', 'There is a talk with the team manager after the writing task.', 'If you are shortlisted, you will be in the final round.', 'The final round is a case discussion.']) {
      expect([t, givesWhatNobodyWrote(t, texts)]).toEqual([t, null]);
    }
  });
});

describe('asSourcesSay', () => {
  const src = { texts: [JD, ...NOTES.map(([, t]) => t)].map((text) => ({ text, ofJob: true })), asked: ['how far is the metro?'], pay: false };
  it('takes out only what a source states about the same thing', () => {
    expect(asSourcesSay('The metro is a 5-minute walk.', src)).toBe('The metro is a some time walk.');
    expect(asSourcesSay('The gym is a 5-minute walk.', { ...src, asked: ['is there a gym?'] })).toContain('5-minute');
    expect(asSourcesSay('The call takes 5 minutes.', src)).toContain('5 minutes');
    expect(asSourcesSay('We trained 17K professionals.', { ...src, pay: true })).toContain('17K');
    expect(asSourcesSay('If you are shortlisted, there is a writing task.', { ...src, texts: [{ text: 'No process here.', ofJob: true }] })).toContain('shortlisted');
  });
  it('leaves everything else letter by letter, and never throws', () => {
    const t = 'Shift 10 AM से 7 PM तक है। ठीक है?\nHere: १० लोग.';
    expect(asSourcesSay(t, { texts: [], asked: [], pay: false })).toBe(t);
    expect(asSourcesSay('', src)).toBe('');
  });
});

it('needsEnding: a yes or a no with its fact is an answer to one yes-or-no question only', () => {
  const asks = (t: string): boolean => t.includes('?');
  expect(needsEnding('Haan, apna laptop pehle hafte chalega.', ['mera chalega kya?'], asks, 'x')).toBe(false);
  expect(needsEnding('Yes.', ['is there a gym?'], asks, 'x')).toBe(true);
  expect(needsEnding('Yes, the desk is yours all day.', ['how big is the gym?'], asks, 'x')).toBe(true);
  expect(needsEnding('Yes, the desk is yours all day.', ['is there a gym and a pool?'], asks, 'x')).toBe(true);
});

describe('her own "I don\'t have ..." stays', () => {
  const PROCESS = 'The hiring process has a phone screening, a writing task round and a case discussion.';
  const SHIFT = 'The shift timing is 10 AM to 7 PM.';
  const END = "I don't have any other details.";
  it.each([
    [['Shift timing, notice period?'], SHIFT], [['Shift timing & notice period?'], SHIFT], [['Shift timing / notice period?'], SHIFT], [['Shift timing plus notice period?'], SHIFT], [['Shift timing, also notice period?'], SHIFT],
    [['Shift timing along with notice period?'], SHIFT], [['Shift timing? notice period bhi batao'], SHIFT], [['Shift timing ke saath mein notice period?'], SHIFT], [['शिफ्ट टाइमिंग तथा नोटिस पीरियड?'], SHIFT],
    [['What is the shift timing?', 'notice period'], SHIFT], [['Shift mein kitna paisa milta hai?'], SHIFT], [['Shift allowance kitna hai?'], SHIFT], [['shift ki tankhwah?'], SHIFT], [['shift earning?'], SHIFT], [['शिफ्ट में कितना पैसा?'], SHIFT],
    [['How long does the hiring process take?'], PROCESS], [['हायरिंग प्रोसेस कितने दिन का है?'], PROCESS], [['How long is the case discussion?'], PROCESS], [['Who takes the writing task round?'], PROCESS],
  ])('%s', async (q, words) => {
    for (const bot of BOTS) expect([bot, await sent(bot, q, `${words} ${END}`)]).toEqual([bot, expect.stringContaining(END)]);
  });
  it('a yes with one of "any ... or ..." answers it: no fixed line after it', () => {
    const asks = (t: string): boolean => /\?|^will|^is/.test(t);
    expect(needsEnding('Yes, there is a phone screening, a writing task and a case discussion.', ['will there be any interview or writing task'], asks, 'x')).toBe(false);
    expect(needsEnding('Yes, there is a cab for the last shift.', ['is there a cab or a canteen?'], asks, 'x')).toBe(true);
    expect(needsEnding('Yes, there is a phone screening and a case discussion.', ['will there be any test or assignment'], asks, 'x')).toBe(true);
    expect(needsEnding('No, there is no writing task at all.', ['will there be any test or assignment'], asks, 'x')).toBe(true);
    expect(needsEnding('Yes, there is an assignment for everybody.', ['will there be any test and any assignment'], asks, 'x')).toBe(true);
  });
});
