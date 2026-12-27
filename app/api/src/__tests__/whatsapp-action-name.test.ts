/**
 * M066 release C, N111: the model writes the name of the action `unknown` into Christy's Hinglish answers. It never goes
 * out, in both bots, with natural chat on and off. The 13 sentences are answers of the real model to invented questions.
 */
import { describe, expect, it } from 'vitest';
import { proposeChatReply, withoutActionName } from '../integrations/whatsapp/chat.js';
import { proposeLexyReply } from '../integrations/whatsapp/lexy-chat.js';
import { saysNoDetail, wordsStandAlone } from '../integrations/whatsapp/texts.js';

const SENT: ReadonlyArray<[string, string]> = [
  ["Dress code ke baare mein mujhe koi detail nahi hai, yeh unknown hai. Call ke liye agar abhi convenient nahi hai toh *Call me tomorrow* tap kar dijiye.", "Dress code ke baare mein mujhe koi detail nahi hai. Call ke liye agar abhi convenient nahi hai toh *Call me tomorrow* tap kar dijiye."],
  ["Is job ke baare mein mujhe mock interview ka detail nahi hai, yeh unknown hai. Aapne call ke liye Yes kaha tha, main aapko calling hours mein call karungi.", "Is job ke baare mein mujhe mock interview ka detail nahi hai. Aapne call ke liye Yes kaha tha, main aapko calling hours mein call karungi."],
  ["Iske baare mein mere paas koi detail nahi hai, yeh unknown hai.", "Iske baare mein mere paas koi detail nahi hai."],
  ["Haha, iske baare mein mere paas koi detail nahi hai, yeh unknown hai. Waise main aapko calling hours mein call karungi, jaise aapne Yes kaha tha.", "Haha, iske baare mein mere paas koi detail nahi hai. Waise main aapko calling hours mein call karungi, jaise aapne Yes kaha tha."],
  ["Hiring ke teen steps hain: ek short call, team ke saath ek baat, aur last round manager ke saath. Call ka detail mere paas unknown hai.", "Hiring ke teen steps hain: ek short call, team ke saath ek baat, aur last round manager ke saath. Call ka detail mere paas nahi hai."],
  ["Last round manager ke saath hota hai, jaisa maine bataya. Iske alawa call ke baare mein detail mere paas unknown hai.", "Last round manager ke saath hota hai, jaisa maine bataya. Iske alawa call ke baare mein detail mere paas nahi hai."],
  ["Ji haan, role ke liye freshers apply kar sakte hain. Training ke baare mein mujhe detail nahi hai, yeh unknown hai.", "Ji haan, role ke liye freshers apply kar sakte hain. Training ke baare mein mujhe detail nahi hai."],
  ["Training ke baare mein mujhe detail nahi hai, yeh unknown hai. Role ke liye freshers apply kar sakte hain, aur main aapko is number par short screening call karungi.", "Training ke baare mein mujhe detail nahi hai. Role ke liye freshers apply kar sakte hain, aur main aapko is number par short screening call karungi."],
  ["Iske baare mein mere paas koi detail nahi hai, yeh unknown hai. Role ke baare mein jo job description mein hai, wahi main bata sakti hoon.", "Iske baare mein mere paas koi detail nahi hai. Role ke baare mein jo job description mein hai, wahi main bata sakti hoon."],
  ["Dress code ke baare mein mujhe koi detail nahi hai, yeh unknown hai. Call ke liye abhi theek nahi hai to *Call me tomorrow* tap kar dijiye.", "Dress code ke baare mein mujhe koi detail nahi hai. Call ke liye abhi theek nahi hai to *Call me tomorrow* tap kar dijiye."],
  ["Is job ke baare mein mujhe mock interview ka detail nahi hai, yeh unknown hai. Aapne call ke liye Yes kaha tha, main aapko jald hi call karungi.", "Is job ke baare mein mujhe mock interview ka detail nahi hai. Aapne call ke liye Yes kaha tha, main aapko jald hi call karungi."],
  ["Appraisal ke baare mein mujhe koi detail nahi hai, yeh unknown hai. Main aapko jald hi call karungi.", "Appraisal ke baare mein mujhe koi detail nahi hai. Main aapko jald hi call karungi."],
  ["Haha, is job ke liye pets allowed hain ya nahi, mujhe iska detail nahi hai, yeh unknown hai. Main aapko jald hi call karungi.", "Haha, is job ke liye pets allowed hain ya nahi, mujhe iska detail nahi hai. Main aapko jald hi call karungi."],
];
const MORE: ReadonlyArray<[string, string]> = [
  ['Iska detail nahi hai, ye abhi unknown hai, main team se poochungi.', 'Iska detail nahi hai, main team se poochungi.'],
  ['Yeh unknown hai. Office Bengaluru mein hai.', 'Office Bengaluru mein hai.'],
  ['Office Bengaluru mein hai. Woh unknown hai.', 'Office Bengaluru mein hai.'],
  ['Yeh unknown hai, office Bengaluru mein hai.', 'Office Bengaluru mein hai.'],
  ['Mujhe iska detail nahi hai, aur yeh "unknown" hai.', 'Mujhe iska detail nahi hai.'],
  ['Shift ka time mujhe abhi unknown hai.', 'Shift ka time mujhe abhi nahi hai.'],
  ['Hamare paas unknown hai.', 'Hamare paas nahi hai.'],
  ['मुझे इसकी जानकारी नहीं है, यह unknown है।', 'मुझे इसकी जानकारी नहीं है।'],
  ['इसकी जानकारी मेरे पास unknown है।', 'इसकी जानकारी मेरे पास नहीं है।'],
  ['Yeh unknown hai.', ''],
];
const STAYS = [
  'The start date is unknown.', 'The start date is unknown, I can check with the team.', 'That is unknown to me.', 'Unknown numbers may call you, please pick up.',
  'Start date unknown hai.', 'Calls unknown number se aate hain.', 'Kya yeh unknown hai?', 'Office Bengaluru mein hai.',
];

describe('N111: the name of the action in her words', () => {
  it('the 13 sentences that were sent, and other forms', () => {
    for (const [raw, clean] of [...SENT, ...MORE]) expect([raw, withoutActionName(raw)]).toEqual([raw, clean]);
  });
  it('a sentence that only has the word stays letter for letter', () => {
    for (const t of STAYS) expect(withoutActionName(t)).toBe(t);
  });
  it('the repaired sentence still says that she has no detail, so no second line follows', () => {
    for (const [raw, clean] of SENT) expect([raw, saysNoDetail(clean), wordsStandAlone(clean)]).toEqual([raw, true, true]);
  });

  const job = { title: 'Sales Associate', description: 'Inside Sales Associate in our Bengaluru office. Freshers can apply.' };
  const propose = async (bot: string, natural: boolean, action: string, reply: string) => {
    const deps = { runner: { runDeepseek: async () => JSON.stringify({ action, reply }) } } as never;
    const chat = [{ from: bot, text: 'Hi {name}, thanks for applying.' }, { from: 'candidate', text: 'dress code kya hai?' }];
    return (bot === 'christy'
      ? await proposeChatReply({ job, lane: 'warm', state: 'notice_sent', allowed: ['no', 'stop', 'tomorrow'], hours: { open: '09:00', close: '21:00' }, chat, ...(natural ? { natural: { timeOpen: false } } : {}) } as never, deps)
      : await proposeLexyReply({ job, inviteStatus: 'not_booked', approvedAnswers: [], chat, ...(natural ? { natural: true } : {}) } as never, deps)) as { kind: string; text?: string | null };
  };
  it.each(['christy', 'lexy'].flatMap((b) => [true, false].map((n): [string, boolean] => [b, n])))('%s, natural %s: it never leaves the bot, as an answer or as "no detail"', async (bot, natural) => {
    for (const action of ['reply', 'unknown']) {
      const r = await propose(bot, natural, action, 'Dress code ke baare mein mujhe koi detail nahi hai, yeh unknown hai.');
      expect([action, r.text]).toEqual([action, 'Dress code ke baare mein mujhe koi detail nahi hai.']);
      // Nothing left: never an empty message.
      const none = await propose(bot, natural, action, 'Yeh unknown hai.');
      expect([action, none.kind === 'reply', none.text ?? '']).toEqual([action, false, '']);
    }
  });
});
