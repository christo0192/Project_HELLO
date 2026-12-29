/**
 * natural-undo.ts: which words take a call or an application back, and which only look like it. What is then done is the
 * database's part (whatsapp-indep-undo.test.ts). Invented sentences.
 */
import { describe, expect, it } from 'vitest';
import { decidesTheirFit, namesJob, nothingAboutTimes, mayTakeBack, readUndo, refusedTimes, withdraws } from '../integrations/whatsapp/natural-undo.js';

const NOW = '2026-11-03T09:30:00.000Z';   // Tuesday 3 PM in India
const short = (t: string): string => {
  const u = readUndo(t, NOW);
  if (u === null) return '-';
  const { k, ...rest } = u;
  return [k, ...Object.entries(rest).map(([a, b]) => (b === true ? a : `${a}=${Array.isArray(b) ? b.join('/') : b}`))].join(' ');
};

describe('cancel the call', () => {
  it.each([
    ['Cancel the call at 5', 'call at=0500/1700'],
    ['cancel the call', 'call'],
    ['Please cancel my 5 pm call', 'call at=1700'],
    ['Can you cancel the call for today?', 'call day=20261103'],
    ["Cancel tomorrow's call please", 'call day=20261104'],
    ['I want to cancel the call, sorry', 'call'],
    ['I need to cancel my booked call at 5:30 pm', 'call at=1730'],
    ['Cancel the call, I got busy', 'call'],
    ['call cancel kar do', 'call'],
    ['5 baje wali call cancel kar dijiye', 'call at=0500/1700'],
    ['aaj ki call cancel karo please', 'call day=20261103'],
    ['कॉल कैंसिल कर दो', 'call'],
    ['5 बजे वाली कॉल कैंसल कर दीजिए', 'call at=0500/1700'],
    ['आज की कॉल रद्द कर दो', 'call day=20261103'],
    ['cancle the call pls', 'call'],
    ['cancel it', 'call bare'],
    ['cancel the 5 pm one', 'call at=1700'],
    ['cancel the call for the sales role', 'call of=sales'],
  ])('%s', (t, want) => expect(short(t)).toBe(want));
  it.each([
    "don't cancel the call", 'do not cancel', 'cancel and call me at 6', 'cancel the call and call me at 6 instead', 'Cancel 5, make it 6',
    'can I cancel the call later?', 'how do I cancel the call?', 'what happens if I cancel the call?', 'call cancel mat karo', 'was the call cancelled by you?',
    'my call is cancelled?', 'So the call is cancelled?', 'the call at 5 is cancelled?', 'Will you cancel the call?', 'would you cancel the call at 5?', 'kya call cancel ho gayi?',
    'My last company cancelled the offer', 'cancel the call, can we do tomorrow at 11?', 'will you cancel the call if I am late?', 'I had to cancel my dentist appointment to be here',
  ])('nothing: %s', (t) => expect(short(t)).toMatch(/^-$|^done$/));
});

describe('an application taken back', () => {
  it.each([
    ["I'd like to withdraw my application for the Account Manager role", 'out of=account manager'],
    ['I would like to withdraw my application', 'out'],
    ['please withdraw my application from the sales job. I got another offer.', 'out of=sales'],
    ['Cancel my application', 'out'],
    ['cancel my application for the sales role', 'out of=sales'],
    ['I am withdrawing from this role', 'out here'],
    ['I want to withdraw from the process, thank you', 'out here'],
    ['I withdraw my application for the sales role but I am still interested in the account manager role', 'out of=sales'],
    ['withdraw both my applications', 'out all'],
    ['I am not interested in this role, please withdraw my application', 'out'],
    ["Withdraw my application, I don't want this job", 'out'],
    ['mujhe yeh job nahi chahiye, meri application cancel kar do', 'out'],
    ['sales wali job ki application withdraw kar do', 'out of=sales'],
    ['meri application wapas le lo', 'out'],
    ['mujhe apni application withdraw karna hai', 'out'],
    ['inside sales wala application withdraw kar dijiye', 'out of=inside sales'],
    ['मेरा आवेदन वापस ले लो', 'out'],
    ["Don't call me for the sales job", 'out of=sales stop'],
    ['No calls for the sales role please', 'out of=sales stop'],
    ['please stop calling me about the account manager position', 'out of=account manager stop'],
    ['sales job ke liye call mat karna', 'out of=sales stop'],
    ['Not interested in the sales role', 'out of=sales stop'],
    ["I don't want the sales job", 'out of=sales stop'],
  ])('%s', (t, want) => expect(short(t)).toBe(want));
  it.each([
    ['After talking to my family I have decided on withdrawing my candidature for the sales role', 'maybe of=sales'],
    ['I withdraw my application, unless the salary is better', 'maybe'],
    ['Withdraw my application? No, I am still interested', 'maybe'],
    ['Please cancel my application. No wait, keep it', 'maybe'],
    ['I want to withdraw my application. No, sorry, ignore that', 'maybe'],
    ['Withdraw? no no, please call me', 'maybe'],
    ['I want to withdraw my application. I am still interested', 'maybe'],
    ['withdraw my application, I need to know the salary first', 'maybe'],
    ['can you withdraw my application?', 'maybe'],
    ['I am thinking about it and may withdraw my application for the sales role', 'maybe of=sales'],
    ['meri application cancel kar do. nahi ruko, rehne do', 'maybe'],
    ['Hello, due to the location I must take a step back and withdraw my application here', 'maybe'],
  ])('asked once more: %s', (t, want) => expect(short(t)).toBe(want));
  it.each([
    'how do I withdraw my application?', "I don't want to withdraw my application", 'can I withdraw later if I change my mind?', 'stop', "don't call me", "don't call me again",
    "don't call me today", "don't call me before 6", "don't call me for the next 3 days", 'I want to withdraw money', 'no calls please', 'not interested', "I'm not interested in this role",
    'I missed the call. Will you cancel my application?', 'Will you close my application?', 'Would you delete my profile?', 'kya aap meri application cancel kar doge?', 'call miss ho gaya, application cancel karoge kya',
    'I am withdrawing from my current role, notice is 30 days', 'I am withdrawing from my current job. My notice is 30 days', 'I have to pull out of my current company', 'main apni current job se withdraw kar raha hoon',
    'I withdraw my question', 'my friend wants to withdraw his application',
    "I don't want this job", 'mujhe yeh job nahi chahiye',
    'what happens if I withdraw my application?', 'should I withdraw my application?', 'I have not withdrawn my application', "don't call me for this job",
  ])('nothing: %s', (t) => expect(short(t)).toBe('-'));
  it.each([
    ['only for the sales job, please confirm', 'only of=sales'], ['just the sales role', 'only of=sales'], ['sirf sales wali job ke liye', 'only of=sales'], ['sales job only', 'only of=sales'],
    ['is that done now?', 'done'], ['Is it cancelled?', 'done'], ['please confirm', 'done'], ['ho gaya?', 'done'],
  ])('%s', (t, want) => expect(short(t)).toBe(want));
});

it('a job named in the withdrawal is not taken for the job of the chat', () => {
  for (const t of ['withdraw my application for the other role', 'the other role please withdraw', 'Inside Sales wala application withdraw kar dijiye']) {
    expect(withdraws(t), t).toBe(false);
    expect(short(t), t).toMatch(/^(?:out|maybe) of=/);
  }
  expect(withdraws('I withdraw')).toBe(true);
});

describe('which job they name', () => {
  it.each([
    ['what about the account manager role?', 'account manager'], ['is the sales job remote?', 'sales'], ['tell me about the role', undefined],
    ['what are the hours?', undefined], ['Is this job full time?', undefined], ['I have three years in a sales job', undefined],
  ])('%s', (t, want) => (want === undefined ? expect(namesJob(t)).toBeUndefined() : expect(namesJob(t)).toContain(want)));
});

describe('answer first', () => {
  const them = (text: string) => ({ from: 'candidate', text });
  const her = (text: string) => ({ from: 'christy', text });
  it.each([
    [['I have 9 years experience and 60 days notice, is that a problem?'], true], [["I'm not looking for a job right now"], false], [['make it 7'], false], [['can we connect?'], false], [['noon is fine'], false], [['10 min mein karo'], false],
    [['after lunch works, what is the pay?'], false], [['is anytime fine?'], false], [['60 days notice, will that be ok?'], true], [['what is the shift timing?'], true],
    [['can we talk at 6?'], false], [['tomorrow'], false], [['when will you call?'], false], [['kal baat karte hain'], false], [['6'], false],
  ] as [string[], boolean][])('%j says nothing about a time for the call: %s', (t, want) => expect(nothingAboutTimes(t, 'The role is in Pune.')).toBe(want));
  it('her own question for a time makes any answer one', () => expect(nothingAboutTimes(['anything is okay'], 'Which time suits you? Tap See times to pick one.')).toBe(false));
  it('refused times stay refused until they ask for a call or a time', () => {
    const no = [her('Which time suits you?'), them("I don't want to book before this is clear")];
    expect(refusedTimes(no, NOW)).toBe(true);
    expect(refusedTimes([...no, her('Which part?'), them('is the notice period a problem?')], NOW)).toBe(true);
    expect(refusedTimes([...no, her('Which part?'), them('ok, call me tomorrow at 11 am')], NOW)).toBe(false);
    expect(refusedTimes([...no, her('Which part?'), them('can we schedule the call?')], NOW)).toBe(false);
    expect(refusedTimes([them('what are the hours?')], NOW)).toBe(false);
  });
  it('she does not decide whether they fit', () => {
    const ask = ['9 years experience and 60 days notice, is that a problem?'];
    for (const s of ["That's no problem.", "No, that's fine.", '60 days notice is okay.', 'Your experience is enough.', 'You are a good fit for this.']) expect(decidesTheirFit(s, ask), s).toBe(true);
    for (const s of ['The role asks for 2 to 5 years of experience.', "I can't say if your notice period fits.", 'I do not have that detail here.']) expect(decidesTheirFit(s, ask), s).toBe(false);
    expect(decidesTheirFit("That's fine.", ['I will be late'])).toBe(false);
  });
  it.each(['Drop both my applications, I took another job', 'Please withdraw both', 'withdraw everything', 'dono applications cancel kar do',
    'Dono job se withdraw kar do, mujhe job mil gayi', 'sab applications wapas le lo', 'withdraw from both roles'])('both: "%s"', (text) => {
    expect(readUndo(text, '2026-11-03T08:30:00Z')).toEqual({ k: 'out', all: true });
  });
  it.each(['drop me a message', 'drop the call', 'call dropped', 'dono jobs ke baare mein batao', 'I read everything', 'tell me everything',
    'where do I drop my application', 'should I drop both my applications?', 'I like both jobs', 'can you drop both job descriptions here'])('nothing taken back: "%s"', (text) => {
    expect(readUndo(text, '2026-11-03T08:30:00Z')).toBeNull();
  });
  it('"drop" alone can be "hand in", "not interested in both" is not a withdrawal: asked', () => {
    expect(readUndo('I want to drop my application for the sales role', null)).toMatchObject({ k: 'maybe', of: 'sales' });
    expect(readUndo('I am not interested in both jobs', null)).toEqual({ k: 'maybe', all: true });
  });
  it.each(['AI ko interview nahi dunga', 'main bot se baat nahi karungi', 'Mujhe AI interview nahi dena hai', 'A.I. se interview nhi dena', 'nahi karna mujhe AI wala interview',
    'मैं एआई को इंटरव्यू नहीं दूंगा', 'मशीन से बात नहीं करनी', 'AI interview manzoor nahi', 'रोबोट से इंटरव्यू मंज़ूर नहीं', 'Not with a bot, sorry',
    "I don't want to talk to a bot"])('no interview by a machine: asked: "%s"', (text) => {
    expect(readUndo(text, '2026-11-03T08:30:00Z')).toEqual({ k: 'maybe' });
  });
  it.each(['kya AI interview lega?', 'kya AI interview lega', 'AI interview kaisa hota hai?', 'mujhe AI ka experience nahi hai', 'I have not given an AI interview before', 'AI se interview dena hai kya?',
    'bot se baat nahi ho rahi, call karo', 'computer nahi hai mere paas', 'computer par interview nahi dena', 'AI hai to rehne do', 'AI se baat nahi karni, aap call karo', "I don't want to talk to a bot, call me", 'interview nahi dena aaj', 'mujhe AI ka kaam nahi karna'])('no refusal of a machine: "%s"', (text) => {
    expect(readUndo(text, '2026-11-03T08:30:00Z')).toBeNull();
  });
  it.each(['sab cancel kar do', 'dono cancel kar do', 'drop both', 'I will drop all'])('the calls or the applications: asked: "%s"', (text) => {
    expect(readUndo(text, '2026-11-03T08:30:00Z')).toEqual({ k: 'maybe', all: true });
  });
  it('after a dead model: only words that may take an application back', () => {
    for (const t of ['my call dropped, please call me again', 'How many leaves in this job?', 'is cab drop given for this position?']) expect(mayTakeBack(t), t).toBe(false);
    for (const t of ['Please drop one of my applications', 'take back my application, I do not want it', 'meri application cancel karni hai', 'I am not interested']) expect(mayTakeBack(t), t).toBe(true);
  });
});
