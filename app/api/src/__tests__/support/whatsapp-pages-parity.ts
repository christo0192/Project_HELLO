/**
 * M067 (S28): the turns of both WhatsApp bots, run through their real workers, prompts and filters with a scripted
 * model, and written down byte by byte: what the model is asked (system prompt, user json, options) and what is
 * settled. `fixtures/whatsapp-pages-parity.json` holds the same turns recorded with the code as it was BEFORE pages
 * existed (commit d32e9c1ae); whatsapp-pages-parity.test.ts compares.
 *
 * All data is invented.
 */
import type { ChatDeps } from '../../integrations/whatsapp/chat.js';
import type { runChatTick } from '../../integrations/whatsapp/chat-worker.js';
import type { runLexyChatTick } from '../../integrations/whatsapp/lexy-chat-worker.js';
import type { KnowledgeTrace, TurnKnowledge } from '../../integrations/whatsapp/knowledge.js';

type ChatTickDeps = Parameters<typeof runChatTick>[0];
type LexyChatTickDeps = Parameters<typeof runLexyChatTick>[0];

/** The two workers, passed in so the recorder can run the old ones. */
export interface ParityCode {
  runChatTick: (deps: ChatTickDeps) => Promise<unknown>;
  runLexyChatTick: (deps: LexyChatTickDeps) => Promise<unknown>;
}
export type ReadKnowledge = (notes: TurnKnowledge | undefined) => Promise<TurnKnowledge | undefined>;

export interface ParityRecord {
  /** Each different prompt once; a turn names them by their place. */
  systems: string[];
  prompts: string[];
  turns: Array<{ name: string; asked: Array<[system: number, prompt: number, options: string]>; settled: unknown; versions: string[]; dropped: unknown }>;
}

const JOB = 'Sales role at our Bengaluru office. Shift 11 AM to 8 PM, 5 days a week. You make 1500 learner calls every month.';
const NOTES: TurnKnowledge = {
  items: [
    { id: '11111111-1111-4111-8111-111111111111', heading: 'location', question: 'Where is the office?', text: 'The office is in BTM Layout, Bengaluru.' },
    { id: '22222222-2222-4222-8222-222222222222', heading: 'the_call', question: null, text: 'The call takes about 10 minutes, in English or Hindi.' },
    { id: '33333333-3333-4333-8333-333333333333', heading: 'the_interview', question: null, text: 'The interview is in English. Office hours are 10 AM to 7 PM.' },
  ],
  payText: 'The pay is told on the call by the hiring team.',
  payItemId: '44444444-4444-4444-8444-444444444444',
  website: 'https://example.com/careers',
};
const ANSWERS = Object.freeze({ answers: [{ question: 'Is there a bond?', answer: 'There is no bond.' }] });

const QUESTIONS = ['What does the company do?', 'office kahan hai?', 'Salary kitni hai?', 'आपकी कंपनी क्या करती है?', 'Is this genuine? Share your website', 'ok'];
const REPLIES: ReadonlyArray<{ action: string; reply: string; topic?: string; from?: unknown }> = [
  { action: 'reply', reply: 'The office is in BTM Layout, Bengaluru.' },
  { action: 'reply', reply: 'It is a sales role. The shift is 11 AM to 8 PM.' },
  { action: 'reply', reply: 'The shift is 1 PM to 10 PM. It is a sales role.' },
  { action: 'reply', reply: 'We have trained 25,000+ engineers since 2014 (p1). You make 1500 calls every month.', from: ['p1'] },
  { action: 'reply', reply: 'The salary is 5 lakh. It is a sales role in Bengaluru.' },
  { action: 'reply', reply: 'This is a fully remote role with rotational shifts.' },
  { action: 'reply', reply: 'The health cover is 5,00,000. The call takes about 10 minutes.' },
  { action: 'reply', reply: 'Message ik_careers on Telegram. The notice period is 30 days.' },
  { action: 'reply', reply: 'A job is assured once you clear training.' },
  { action: 'reply', reply: 'The interview takes 60 minutes and you can join at 7 PM.' },
  { action: 'unknown', reply: "I don't have that detail.", topic: 'company' },
  { action: 'unknown', reply: '', topic: 'other' },
  { action: 'yes', reply: '' },
  { action: 'stop', reply: '' },
  { action: 'website', reply: 'You can check our website.' },
  { action: 'send_link', reply: 'Here is the link.' },
  { action: 'reply', reply: 'You will definitely get the job. It is a sales role.' },
];

export async function recordParity(code: ParityCode, read: ReadKnowledge): Promise<ParityRecord> {
  const out: ParityRecord = { systems: [], prompts: [], turns: [] };
  const place = (list: string[], text: string): number => {
    const i = list.indexOf(text);
    return i >= 0 ? i : list.push(text) - 1;
  };
  const now = '2026-12-01T06:00:00.000Z';
  for (const bot of ['christy', 'lexy'] as const) {
    for (const [k, notes] of [undefined, NOTES].entries()) {
      for (const [q, question] of QUESTIONS.entries()) {
        for (const [r, reply] of REPLIES.entries()) {
          // Every question with a few replies, every reply with a few questions: enough to meet every branch.
          if ((q + r) % 3 !== 0) continue;
          const asked: ParityRecord['turns'][number]['asked'] = [];
          const runner = {
            runDeepseek: async (prompt: string, options: { system?: string } = {}) => {
              const { system, ...rest } = options;
              asked.push([place(out.systems, system ?? ''), place(out.prompts, prompt), JSON.stringify(rest)]);
              return JSON.stringify(reply);
            },
          } as unknown as NonNullable<ChatDeps['runner']>;
          const settled: unknown[] = [];
          const versions: string[] = [];
          const dropped: unknown[] = [];
          const trace = (t: KnowledgeTrace) => { versions.push(t.promptVersion); dropped.push(...t.dropped); };
          // The last bot line is the first reply, so the "same words again" rule is met too.
          const chat = [
            { from: 'candidate', kind: 'text', text: 'Hi' },
            { from: bot, kind: 'text', text: REPLIES[0]!.reply },
            { from: 'candidate', kind: 'text', text: question },
          ];
          const settle = async (...args: unknown[]) => { settled.push(args); return { status: 'ok', sent: 'reply' }; };
          const item = {
            thread_id: 'thread-1', invite_id: 'invite-1', lane: q % 2 === 0 ? 'warm' : 'cold', state: q % 2 === 0 ? 'notice_sent' : 'asked',
            invite_status: 'not_booked', claimed_at: now, job_title: 'Sales Associate', job_description: JOB, deferrals_left: 1, chat,
            approved_answers: r % 2 === 0 ? ANSWERS.answers : [],
          };
          const deps = {
            store: { chatClaim: async () => ({ status: 'ok', items: [item] }), chatSettle: settle, ...(r % 4 === 1 ? { tapOfferable: async () => true, chatSettleTap: settle } : {}) },
            dailyTurns: 100, tapEnabled: r % 4 === 1, knowledgeFor: () => read(notes),
            chatDeps: { runner, model: 'test-model', trace }, clock: () => new Date(now), log: (event: string, fields: unknown) => { settled.push([event, fields]); },
          };
          if (bot === 'christy') await code.runChatTick(deps as unknown as ChatTickDeps);
          else await code.runLexyChatTick(deps as unknown as LexyChatTickDeps);
          out.turns.push({ name: `${bot} k${k} q${q} r${r}`, asked, settled, versions, dropped });
        }
      }
    }
  }
  return out;
}
