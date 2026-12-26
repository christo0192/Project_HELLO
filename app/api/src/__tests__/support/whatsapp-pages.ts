/** M067: turns of both bots with page sections and a scripted model. All data is invented, or public website text. */
import { proposeChatReply, type ChatInput, type ChatResult } from '../../integrations/whatsapp/chat.js';
import type { KnowledgeTrace, TurnKnowledge } from '../../integrations/whatsapp/knowledge.js';
import { proposeLexyReply, type LexyChatInput, type LexyChatResult } from '../../integrations/whatsapp/lexy-chat.js';
import type { SourcePage } from '../../integrations/whatsapp/source-pages.js';

let n = 0;
/** One section; `job` = a source set to one job, else for all jobs. */
export function page(title: string, text: string, scope: 'job' | 'all' = 'all', sourceLabel?: string): SourcePage {
  n += 1;
  const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
  return { id, title, text, oneJob: scope === 'job', sourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ...(sourceLabel === undefined ? {} : { sourceLabel }) };
}

export interface Turn {
  pages?: readonly SourcePage[];
  notes?: readonly string[];
  /** The job description. */
  job?: string;
  title?: string;
  ask?: string;
  answers?: ReadonlyArray<{ question: string; answer: string }>;
}
export interface Asked { system: string; prompt: string; json: Record<string, unknown> }
export interface Said<T> { result: T; asked: Asked[]; trace: KnowledgeTrace | null }

export function knowledgeOf(t: Turn): TurnKnowledge {
  return {
    items: (t.notes ?? []).map((text, i) => ({ id: `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`, heading: 'other' as const, question: null, text })),
    payText: null, payItemId: null, website: null,
    ...(t.pages === undefined ? {} : { pages: t.pages }),
  };
}

/** The scripted answers in order; the last one again when more are asked for. */
function scripted(answers: readonly unknown[], asked: Asked[]) {
  let i = 0;
  return { runDeepseek: async (prompt: string, options?: { system?: string }) => {
    asked.push({ system: options?.system ?? '', prompt, json: JSON.parse(prompt) as Record<string, unknown> });
    const a = answers[Math.min(i, answers.length - 1)];
    i += 1;
    return typeof a === 'string' ? a : JSON.stringify(a);
  } } as never;
}
const model = (reply: unknown): readonly unknown[] => (Array.isArray(reply) ? reply : [typeof reply === 'string' ? { action: 'reply', reply } : reply]);

export async function christy(reply: unknown, t: Turn = {}, input: Partial<ChatInput> = {}): Promise<Said<ChatResult>> {
  const asked: Asked[] = [];
  let trace: KnowledgeTrace | null = null;
  const result = await proposeChatReply({
    job: { title: t.title ?? 'Sales Associate', description: t.job ?? '' }, lane: 'warm', state: 'notice_sent', allowed: ['no', 'stop', 'tomorrow'],
    hours: { open: '09:00', close: '21:00' }, chat: [{ from: 'christy', text: 'Hi {name}, this is Christy.' }, { from: 'candidate', text: t.ask ?? 'Tell me about the company?' }],
    approvedAnswers: t.answers ?? [], knowledge: knowledgeOf(t), ...input,
  }, { runner: scripted(model(reply), asked), trace: (x) => { trace = x; } });
  return { result, asked, trace };
}

export async function lexy(reply: unknown, t: Turn = {}, input: Partial<LexyChatInput> = {}): Promise<Said<LexyChatResult>> {
  const asked: Asked[] = [];
  let trace: KnowledgeTrace | null = null;
  const result = await proposeLexyReply({
    job: { title: t.title ?? 'Sales Associate', description: t.job ?? '' }, inviteStatus: 'not_booked',
    chat: [{ from: 'lexy', text: 'Hi {name}, this is Lexy.' }, { from: 'candidate', text: t.ask ?? 'Tell me about the company?' }],
    approvedAnswers: t.answers ?? [], knowledge: knowledgeOf(t), ...input,
  }, { runner: scripted(model(reply), asked), trace: (x) => { trace = x; } });
  return { result, asked, trace };
}

/** What both bots do with one scripted reply: the words that go, or null when none of them does. */
export async function bothSay(reply: string, t: Turn = {}): Promise<{ christy: string | null; lexy: string | null }> {
  const words = (r: { text?: string | null }): string | null => r.text ?? null;
  return { christy: words((await christy(reply, t)).result as { text?: string }), lexy: words((await lexy(reply, t)).result as { text?: string | null }) };
}
