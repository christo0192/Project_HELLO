/** After a missed interview Lexy says only what the invite link can still do: nothing (missed-interview.ts). */
import { describe, expect, it } from 'vitest';
import { LEXY_FACTS, LEXY_REPLY_BOOKED, LEXY_REPLY_CANCEL_HOW } from '../integrations/whatsapp/texts.js';
import { proposeLexyReply } from '../integrations/whatsapp/lexy-chat.js';
import { falseAfterAMiss, missedInterview } from '../integrations/whatsapp/missed-interview.js';

const c = (text: string) => ({ from: 'candidate', text });
const l = (text: string) => ({ from: 'lexy', text });
type Chat = Array<{ from: string; text: string }>;
async function lexy(status: string, chat: Chat, answer: object, natural = true) {
  let seen = '';
  const deps = { runner: { runDeepseek: async (prompt: string) => { seen = prompt; return JSON.stringify(answer); } } };
  const input = { job: { title: 'Sales Associate', description: 'You call learners. Rotational shift, 10 AM to 7 PM, the time changes every month. You join a team of ten people.' }, inviteStatus: status, approvedAnswers: [], chat: [l('Hi, please pick a time.'), ...chat], ...(natural ? { natural: true } : {}) };
  const result = await proposeLexyReply(input as never, deps as never) as { kind: string; text?: string | null; topic?: string };
  return { result, facts: JSON.parse(seen).facts as string[], canDo: JSON.parse(seen).can_do as string[] | undefined };
}
const MOVE = 'You can move it with the personal link in your calendar invite.';

describe('missedInterview', () => {
  it.each(['I missed my interview yesterday', "I couldn't join the interview", 'I was not able to attend the interview', 'Main interview de nahi paya', 'my interview slot is over', 'I could not make it to the interview', 'I forgot to join the interview', 'I missed my online interview due to a power cut',
    'interview nahi de paya', 'interview nhi de paya', 'interview miss hogaya', 'I could not give the interview yesterday', 'interview nahi de payi', 'My interview time has passed', 'I was not there for my interview yesterday', 'mera interview miss ho gaya', 'interview ka time nikal gaya', 'main interview join nahi kar paya', 'kal interview attend nahi kar saka',
    'मेरा इंटरव्यू छूट गया', 'कल इंटरव्यू अटेंड नहीं कर पाई', 'मेरा इंटरव्यू मिस हो गया', 'I missed my interview, can you tell me if there is another slot?'])('yes: %s', (t) => {
    expect(missedInterview([c(t)])).toBe(true);
  });
  it.each(['Kal ka interview attend nahi kar paunga, time change ho sakta hai?', 'Main interview join nahi kar sakta kal', 'कल इंटरव्यू अटेंड नहीं कर पाऊँगी, समय बदलना है', 'मेरा इंटरव्यू मिस हो जाएगा', 'interview miss ho jayega',
    'I missed your call, can I move my interview?', 'I missed the train, can I move my interview?', 'I missed the train so I will be late for the interview', 'I forgot the time of my interview', 'What if I missed the interview?', 'If I miss it, can I book again?', 'agar interview miss ho gaya to?',
    'interview miss ho gaya to kya hoga?', 'I missed your message, is the interview still open?', "I can't attend the interview tomorrow, can I move it?", "I couldn't attend the interview tomorrow", 'I did not get the invite', "I couldn't find the link", 'I missed the interview link',
    'I could not join your company last year', 'I missed that part, what is the role?', 'I missed my meeting at work, can I move the interview?', 'kal office meeting miss ho gaya', 'pichle saal interview nahi de paya tha', 'I was not available for the slot you gave, can I change?', 'interview ka time nikal gaya kya?', 'interview book nahi hua', 'my last interview time is over at 5?', 'Is my interview time over?', 'I did not join the interview yet, is it at 5?', 'I did not give the interview yet', 'Have I missed my interview?', "I haven't missed my interview, right?", 'Can I change the time?', 'अगर इंटरव्यू छूट गया तो?'])('no: %s', (t) => {
    expect(missedInterview([c(t)])).toBe(false);
  });
  it('is remembered until a new booking', () => {
    const now = 'so how do I get a new time?';
    expect(missedInterview([c('I missed my interview'), l('Sorry to hear that.'), c(now)])).toBe(true);
    expect(missedInterview([c('I missed my interview'), l("I can't see when it was booked."), c(now)])).toBe(true);
    expect(missedInterview([c('I missed my interview'), c('I booked it for 5 but could not come')])).toBe(true);
    expect(missedInterview([c('mera interview miss ho gaya'), c('maine dobara book kar liya')])).toBe(false);
    expect(missedInterview([c('I missed my interview'), l(LEXY_REPLY_BOOKED), c('can I move it?')])).toBe(false);
    expect(missedInterview([c('I missed my interview'), l('Sorry to hear that.'), c('I have booked again, can I move it?')])).toBe(false);
  });
});

const FALSE_ALWAYS = [MOVE, 'Use the link in your invite to book again.', "I can't reschedule it, please use the personal link in your calendar invite.", 'You can reschedule using the link in your email.', 'Your interview is still booked, you can join with the same link.',
  'You will get a new time soon.', 'You will get another chance.', 'Your interview slot is confirmed.', 'आपका इंटरव्यू अभी भी बुक है।', 'Calendar invite ke link se time badal sakte hain.', 'कैलेंडर इनवाइट के लिंक से समय बदल सकते हैं।'];
const FALSE_WHILE_BOOKED = ['The link works until the interview ends.', 'You can book a new time.', 'You can reschedule it.', 'Aap naya time chun sakte hain.', 'Aap slot change kar sakte hain.', 'Aap time change kar sakte hain.', 'Interview ka time change ho sakta hai.', 'आप टाइम चेंज कर सकते हैं।', 'Slot cancel kar dijiye.', 'Aap interview ka time badal sakte hain.', 'आप इंटरव्यू का समय बदल सकते हैं।', 'You can shift the interview.', 'You can join it now.', 'Pick a time that suits you.', 'You can cancel your booking.'];
const JOB = ['The shift is 10 AM to 7 PM.', 'Shift 10 AM se 7 PM tak hai.', 'You help learners who join our courses.', 'The role has a rotational shift.', 'You join a team of ten people.', 'The shift time is 10 AM to 7 PM.', 'Shift ka time har mahine badalta hai.',
  'You send class links to learners.', 'You help learners choose the right course.', 'शिफ्ट का समय हर महीने बदलता है।', 'After your shift it is quiet.', 'Shift ka time change ho sakta hai.', 'शिफ्ट का टाइम चेंज हो सकता है।'];
it('falseAfterAMiss: what the old link, the old booking or somebody else would do', () => {
  for (const t of FALSE_ALWAYS) for (const b of [true, false]) expect([t, b, falseAfterAMiss(t, b)]).toEqual([t, b, true]);
  for (const t of FALSE_WHILE_BOOKED) expect([t, falseAfterAMiss(t, true)]).toEqual([t, true]);
  for (const t of ["The link in your invite can't move it any more.", 'Invite ka link ab time nahi badal sakta.', 'Sorry to hear that you missed it.', "I don't have a detail on a new time.", 'The role is based in Pune.']) for (const b of [true, false]) expect([t, b, falseAfterAMiss(t, b)]).toEqual([t, b, false]);
  for (const t of ['You can pick a new time on the booking page.', 'You can book a new time with the link below.', 'After you book, the Meet link is in the calendar invite.', 'Use the email address and mobile number from your application.', 'After booking, a new calendar invite with the Google Meet link goes to your email.']) expect([t, falseAfterAMiss(t, false)]).toEqual([t, false]);
});

describe('Lexy after a missed interview', () => {
  const chat = [c('I missed my interview, can I reschedule?')];
  it('booked: the false sentence goes, staff see the question, and her facts and can_do say the truth', async () => {
    const r = await lexy('booked', chat, { action: 'reply', reply: `Sorry to hear that. ${MOVE}` });
    expect(r.result).toEqual({ kind: 'unknown', topic: 'other', text: 'Sorry to hear that.' });
    expect(r.facts.join(' ')).toContain('it no longer works');
    expect(r.facts.join(' ')).toContain('you do not know if or how');
    expect(r.facts.join(' ')).not.toContain('It works until the interview ends');
    expect(r.canDo!.join(' ')).not.toContain('move or cancel');
  });
  it('booked: no fixed line that names the dead link', async () => {
    for (const action of ['no', 'send_link']) expect(JSON.stringify((await lexy('booked', chat, { action, reply: '' })).result)).not.toMatch(/invite|booked/);
  });
  it.each(JOB)('an answer about the job goes out: %s', async (t) => {
    for (const status of ['booked', 'not_booked']) expect([status, falseAfterAMiss(t, status === 'booked')]).toEqual([status, false]);
    expect((await lexy('booked', [...chat, l('Sorry to hear that.'), c('ok, and what about the job?')], { action: 'reply', reply: t })).result).toEqual({ kind: 'reply', text: t });
  });
  it('booked: "I can not change the time" is true and goes out', () => {
    expect(falseAfterAMiss('Main time change nahi kar sakti.', true)).toBe(false);
  });
  it('booked: none of the false sentences goes out', async () => {
    for (const t of [...FALSE_ALWAYS, ...FALSE_WHILE_BOOKED]) for (const action of ['reply', 'unknown']) expect([t, JSON.stringify((await lexy('booked', chat, { action, reply: `Sorry to hear that. ${t}`, topic: 'booking' })).result).includes(t)]).toEqual([t, false]);
  });
  it('not missed: the working link and the cancel text stay', async () => {
    for (const q of ['Kal ka interview attend nahi kar paunga, time change ho sakta hai?', 'Main interview join nahi kar sakta kal', 'कल इंटरव्यू अटेंड नहीं कर पाऊँगी, समय बदलना है', 'I missed your call, can I move my interview?', 'I forgot the time of my interview']) expect([q, (await lexy('booked', [c(q)], { action: 'reply', reply: MOVE })).result]).toEqual([q, { kind: 'reply', text: MOVE }]);
    for (const q of ['Kal ka interview attend nahi kar paunga, cancel kar do', 'मेरा इंटरव्यू मिस हो जाएगा, cancel kar do']) expect([q, (await lexy('booked', [c(q)], { action: 'no', reply: '' })).result]).toMatchObject([q, { kind: 'reply', text: LEXY_REPLY_CANCEL_HOW }]);
  });
  it('not booked: a new time on the booking page stays', async () => {
    const r = await lexy('not_booked', chat, { action: 'send_link', reply: 'Sorry to hear that. You can pick a new time on the booking page.' });
    expect(r.result).toEqual({ kind: 'send_link', text: 'Sorry to hear that. You can pick a new time on the booking page.' });
    expect(r.facts.join(' ')).toContain('pick a new time on the booking page');
  });
  it('before the interview nothing is taken away', async () => {
    const r = await lexy('booked', [c('Can I move my interview?')], { action: 'reply', reply: MOVE });
    expect(r.result).toEqual({ kind: 'reply', text: MOVE });
    expect(r.facts.join(' ')).toContain('Shortly before the start');
    expect((await lexy('booked', [c('not interested')], { action: 'no', reply: '' })).result).toMatchObject({ kind: 'reply', text: LEXY_REPLY_CANCEL_HOW });
    expect((await lexy('not_booked', [c('Can I move my interview?')], { action: 'reply', reply: 'Yes.' })).facts).toEqual([...LEXY_FACTS]);
  });
  it('natural chat off: as before', async () => {
    const r = await lexy('booked', chat, { action: 'reply', reply: MOVE }, false);
    expect(r.result).toEqual({ kind: 'reply', text: MOVE });
    expect(r.facts).toEqual([...LEXY_FACTS]);
  });
});
