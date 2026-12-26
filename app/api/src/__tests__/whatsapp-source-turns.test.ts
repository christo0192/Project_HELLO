/**
 * M067: how the live page sections reach a turn. The reads of 0259 (names and parameters against the migration), the
 * side-by-side reader (S3), both workers, and Try it with its route (S2, S20).
 * The runtime's switch (S25) is in whatsapp-knowledge-workers.test.ts. All data is invented.
 */
import { readFileSync } from 'node:fs';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { knowledgeWithPagesReader, type TurnKnowledge } from '../integrations/whatsapp/knowledge.js';
import { DROPPED_REASON_MESSAGES, runKnowledgeTry, type KnowledgeTryDeps, type KnowledgeTryRequest } from '../integrations/whatsapp/knowledge-try.js';
import type { KnowledgeStore } from '../integrations/whatsapp/knowledge-store.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { createSupabaseSourceStore, type SourceTurnStore } from '../integrations/whatsapp/source-store.js';
import type { ClaimedChat, WhatsappStore } from '../integrations/whatsapp/store.js';
import { createWhatsappKnowledgeRouter } from '../routes/whatsapp-knowledge.js';
import { page } from './support/whatsapp-pages.js';

const id = (n: number) => `0a100000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-12-23T05:00:00.000Z';
const row = (n: number, title: string, text: string, one_job = false, more: Record<string, unknown> = {}) => ({ id: id(n), title, text, one_job, source_id: id(500 + n), ...more });
const ABOUT = row(1, 'Who we are', 'Founded in 2014, Interview Kickstart is an interview preparation platform.');
const LIVE = { status: 'ok', enabled: true, pages: [ABOUT] };
const NOTE: TurnKnowledge = { items: [{ id: id(90), heading: 'location', question: null, text: 'The office is near the metro.' }], payText: null, payItemId: null, website: null };

describe('the reads of 0259', () => {
  const sql = readFileSync(new URL('../../../supabase/migrations/0259_whatsapp_sources.sql', import.meta.url), 'utf8');
  const parametersOf = (fn: string): string[] => [...new RegExp(`create or replace function screening_v2\\.${fn}\\(([^)]*)\\)`).exec(sql)![1]!.matchAll(/\b(p_[a-z_]+)\s/g)].map((x) => x[1]!).sort();
  function client(answer: () => unknown) {
    const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const rpc = async (fn: string, args: Record<string, unknown>) => { calls.push({ fn, args }); return answer(); };
    return { calls, store: createSupabaseSourceStore({ rpc } as unknown as SupabaseClient) };
  }
  const READS: Array<[string, (s: SourceTurnStore) => Promise<Record<string, unknown>>, Record<string, unknown>]> = [
    ['whatsapp_source_for_thread', (s) => s.forThread(id(7)), { p_thread_id: id(7) }],
    ['whatsapp_source_for_invite', (s) => s.forInvite(id(8)), { p_invite_id: id(8) }],
    ['whatsapp_source_try', (s) => s.tryPages('lexy', null, true), { p_bot: 'lexy', p_job_mapping_id: null, p_use_drafts: true, p_actor_role: 'admin' }],
  ];
  it.each(READS)('%s: exactly its parameters, and the answer comes back', async (fn, run, args) => {
    const c = client(() => ({ data: { ...LIVE, switches: {} }, error: null }));
    expect(await run(c.store)).toMatchObject({ status: 'ok', pages: [ABOUT] });
    expect(c.calls).toEqual([{ fn, args }]);
    expect(Object.keys(args).sort()).toEqual(parametersOf(fn));
  });
  it.each(READS)('%s: a failure is a code alone, never the error text', async (_fn, run) => {
    for (const [answer, status] of [
      [{ data: null, error: { code: 'PGRST202', message: 'private' } }, 'not_deployed'], [{ data: null, error: { code: '57014', message: 'private' } }, 'db_error'],
      [{ data: null, error: null }, 'bad_answer'], [{ data: { status: 'ok', enabled: true, pages: 'private' }, error: null }, 'bad_answer'], [{ data: { status: 'not_found' }, error: null }, 'not_found'],
    ] as const) expect(await run(client(() => answer).store)).toEqual({ status });
  });
});

describe('S3: the notes and the pages side by side', () => {
  const later = <T,>(value: T, ms: number) => new Promise<T>((r) => { setTimeout(() => r(value), ms); });
  it('both are given; the wait is the longer of the two, not the sum', async () => {
    const started = Date.now();
    const k = await knowledgeWithPagesReader(() => later(NOTE, 150), () => later(LIVE, 150), () => undefined)('x');
    expect(Date.now() - started).toBeLessThan(280);
    expect(k).toMatchObject({ items: NOTE.items, pages: [{ id: ABOUT.id, oneJob: false }] });
  });
  it('no note but a page: the page still goes', async () => {
    expect(await knowledgeWithPagesReader(async () => undefined, async () => LIVE, () => undefined)('x')).toMatchObject({ items: [], payText: null, website: null, pages: [{ title: 'Who we are' }] });
  });
  it('a late, failed or refused read: the notes alone, and its code once', async () => {
    const cases: Array<[() => Promise<Record<string, unknown>>, string]> = [
      [() => later(LIVE, 400), 'timeout'], [async () => { throw new Error('https://private.example'); }, 'threw'], [async () => ({ status: 'db_error' }), 'db_error'], [async () => null as never, 'bad_answer'],
    ];
    for (const [read, code] of cases) {
      const unread = vi.fn();
      expect(await knowledgeWithPagesReader(async () => NOTE, read, unread, 40)('x')).toBe(NOTE);
      expect(unread.mock.calls).toEqual([[code]]);
    }
  });
  it('switched off or empty: the notes as they are, nothing logged', async () => {
    const unread = vi.fn();
    for (const a of [{ status: 'ok', enabled: false, pages: [ABOUT] }, { status: 'ok', enabled: true, pages: [] }]) {
      expect(await knowledgeWithPagesReader(async () => NOTE, async () => a, unread)('x')).toBe(NOTE);
    }
    expect(unread).not.toHaveBeenCalled();
  });
  it('unread notes: the turn has no page either, for a page must not speak without the note that corrects it', async () => {
    await expect(knowledgeWithPagesReader(async () => { throw new Error('x'); }, async () => LIVE, () => undefined)('x')).rejects.toThrow('x');
  });
});

describe('the workers', () => {
  const chat = (...texts: Array<[string, string]>) => texts.map(([from, text]) => ({ from, kind: 'text', text }));
  async function turn(bot: 'christy' | 'lexy', replies: unknown[], history: Array<[string, string]>, reads: Array<Record<string, unknown>>) {
    const prompts: string[] = [];
    const settled: unknown[][] = [];
    let r = 0;
    let n = 0;
    const read = vi.fn(async () => reads[Math.min(r++, reads.length - 1)]!);
    const deps = {
      store: {
        chatClaim: async () => ({ status: 'ok', items: [{
          thread_id: 'thread', invite_id: 'invite', lane: 'warm', state: 'notice_sent', invite_status: 'not_booked', claimed_at: NOW,
          job_title: 'Sales Associate', job_description: '', deferrals_left: 1, approved_answers: [], chat: chat(...history),
        }] }),
        chatSettle: async (...a: unknown[]) => { settled.push(a); return { status: 'ok', sent: 'chat' }; },
      },
      dailyTurns: 100, clock: () => new Date(NOW), log: () => undefined, knowledgeFor: knowledgeWithPagesReader(async () => undefined, read, () => undefined),
      chatDeps: { runner: { runDeepseek: async (p: string) => { prompts.push(p); return JSON.stringify(replies[Math.min(n++, replies.length - 1)]); } } },
    };
    await (bot === 'christy' ? runChatTick(deps as never) : runLexyChatTick(deps as never));
    return { prompts, read, said: JSON.stringify(settled) };
  }
  const FOUNDED = { action: 'reply', reply: 'The company was founded in 2014.', from: ['p1'] };
  it('an answer from a page is settled without a trace of the page', async () => {
    for (const bot of ['christy', 'lexy'] as const) {
      const { said, prompts } = await turn(bot, [FOUNDED], [['candidate', 'company kab start hui thi?']], [LIVE]);
      expect(prompts[0]).toContain('"pages":[{"id":"p1"');
      expect(said).toContain('The company was founded in 2014.');
      expect(said).not.toMatch(/p1|pages|0a100000/);
    }
  });
  it('the same question twice: the answer goes again after the short lead, never "I do not know"', async () => {
    for (const bot of ['christy', 'lexy'] as const) {
      const { said } = await turn(bot, [FOUNDED], [['candidate', 'When was it founded?'], [bot, FOUNDED.reply], ['candidate', 'sure? when was it founded?']], [LIVE]);
      expect(said).toContain('As I mentioned: The company was founded in 2014.');
    }
  });
  it('archived in the middle of a turn: one read, so the whole turn (its second try too) sees the same pages, and the next turn none', async () => {
    const gone = { ...LIVE, pages: [] };
    const now = await turn('christy', ['not json', FOUNDED], [['candidate', 'When was it founded?']], [LIVE, gone]);
    expect(now.read).toHaveBeenCalledTimes(1);
    expect(new Set(now.prompts.map((p) => p.includes('"pages":'))).size).toBe(1);
    const next = await turn('christy', [{ action: 'unknown', reply: '', topic: 'company' }], [['candidate', 'When was it founded?']], [gone]);
    expect(next.prompts[0]).not.toContain('"pages"');
  });
});

describe('S2, S20: Try it', () => {
  const JOB = id(900);
  const tryItems = async () => ({ status: 'ok', enabled: true, pay_allowed: false, website: null, job: { title: 'Sales Associate', description: '' }, items: [] });
  const REQ: KnowledgeTryRequest = { bot: 'christy', job_mapping_id: JOB, use: 'draft', christy_situation: 'warm_before_call', chat: [{ from: 'candidate', text: 'When was the company founded?' }] };
  const runner = (answer: unknown) => { const prompts: string[] = []; return { prompts, runner: { runDeepseek: async (p: string) => { prompts.push(p); return JSON.stringify(answer); } } }; };
  const FOUNDED = { action: 'reply', reply: 'The company was founded in 2014.', from: ['p1'] };
  const LABELLED = { ...LIVE, pages: [{ ...ABOUT, source_label: 'About us page' }] };
  async function tried(answer: unknown, pages?: KnowledgeTryDeps['pages'], req: Partial<KnowledgeTryRequest> = {}) {
    const r = runner(answer);
    const out = await runKnowledgeTry({ ...REQ, ...req }, { store: { tryItems } as never, runner: r.runner, log: () => undefined, ...(pages ? { pages } : {}) });
    if ('error' in out) throw new Error('unexpected');
    return { ...r, out };
  }
  it('both bots: "Answer from: <source>, <section>", with drafts or live as asked', async () => {
    for (const [bot, use] of [['christy', 'draft'], ['lexy', 'live']] as const) {
      const pages = vi.fn(async () => LABELLED);
      const { out, prompts } = await tried(FOUNDED, pages, { bot, use });
      expect(pages.mock.calls).toEqual([[bot, JOB, use === 'draft']]);
      expect(prompts[0]).toContain('"pages"');
      expect(out.messages[0]).toMatchObject({ by: 'bot', text: 'The company was founded in 2014.' });
      expect(out.answer_from).toEqual([{ source: 'About us page', section: 'Who we are' }]);
      expect(out.items_given).toEqual([]);
      expect(out).not.toHaveProperty('sources_unread');
    }
  });
  it('a fixed line comes from no page, even when the model says so', async () => {
    const { out } = await tried({ action: 'unknown', reply: '', topic: 'company', from: ['p1'] }, async () => LABELLED);
    expect(out.messages.every((m) => m.by === 'code')).toBe(true);
    expect(out.answer_from).toEqual([]);
  });
  it('a sentence only an all-jobs page backs is shown as removed, with its reason in words', async () => {
    const { out } = await tried({ action: 'reply', reply: 'The company was founded in 2014. This is a fully remote role.' },
      async () => ({ ...LABELLED, pages: [...LABELLED.pages, { ...ABOUT, id: id(77), title: 'Life here', text: 'We care about people. Everybody works from home.', source_label: 'Careers page' }] }));
    expect(out.dropped).toEqual([{ text: 'This is a fully remote role.', reason: 'filter_all_jobs', reason_message: DROPPED_REASON_MESSAGES.filter_all_jobs }].map((d) => expect.objectContaining({ text: d.text, reason: d.reason })));
    expect(DROPPED_REASON_MESSAGES.filter_all_jobs).toBeTruthy();
  });
  it('unread sources are said, and the bot answers without them', async () => {
    for (const read of [async () => ({ status: 'not_deployed' }), async () => { throw new Error('x'); }]) {
      const { out, prompts } = await tried({ action: 'reply', reply: 'Hello.' }, read);
      expect(prompts[0]).not.toContain('"pages"');
      expect(out.sources_unread).toBe(true);
      expect(out).not.toHaveProperty('answer_from');
    }
  });
  it('S28: without the read the prompt and the answer are as before, field for field', async () => {
    const { out, prompts } = await tried(FOUNDED);
    expect(prompts[0]).not.toContain('"pages');
    for (const key of ['answer_from', 'sources_unread']) expect(out).not.toHaveProperty(key);
    const empty = await tried(FOUNDED, async () => ({ status: 'ok', pages: [] }));
    expect(empty.prompts).toEqual(prompts);
  });

  function post(role: 'admin' | 'interviewer', env: Record<string, string>, tryPages = vi.fn(async () => LABELLED as Record<string, unknown>)) {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => { (req as unknown as { authUser: unknown }).authUser = { id: id(1), appRole: role, active: true, shared: false }; next(); });
    app.use(createWhatsappKnowledgeRouter({
      store: () => ({ tryItems, settingsRead: async () => ({ status: 'ok', settings: { enabled: true, pay_allowed: false, website: null, ta_access: true, version: 1 } }) }) as unknown as KnowledgeStore,
      config: () => loadWhatsappConfig(env as NodeJS.ProcessEnv), tryRunner: () => runner(FOUNDED).runner, sourceTries: () => ({ tryPages }),
    }));
    return { tryPages, res: request(app).post('/try').send(REQ) };
  }
  it('the route: an admin with Sources on gets the sources; an interviewer with access to Knowledge gets nothing about them', async () => {
    const admin = post('admin', { WHATSAPP_SOURCES_ENABLED: 'true' });
    expect((await admin.res).body.answer_from).toEqual([{ source: 'About us page', section: 'Who we are' }]);
    expect(admin.tryPages.mock.calls).toEqual([['christy', JOB, true]]);
    const ta = post('interviewer', { WHATSAPP_SOURCES_ENABLED: 'true' });
    const body = (await ta.res);
    expect(body.status).toBe(200);
    expect(JSON.stringify(body.body)).not.toMatch(/answer_from|sources|About us page/);
    expect(ta.tryPages).not.toHaveBeenCalled();
  });
  it('the route: with Sources off nothing is read and no field is added', async () => {
    const off = post('admin', {});
    const { body } = await off.res;
    expect(body.messages).toHaveLength(1);
    expect(body).not.toHaveProperty('answer_from');
    expect(off.tryPages).not.toHaveBeenCalled();
  });
});

describe('S2 to S6 with N44: a time question is open, natural chat is on, and the answer is on a page', () => {
  const slot = 'bkask_202611041700';
  const run = async (text: string, answers: readonly unknown[], earlier: unknown[] = []) => {
    const asked: Record<string, unknown>[] = [];
    const sent: unknown[][] = [];
    let i = 0;
    const r = await runChatTick({
      store: {
        chatClaim: async () => ({ status: 'ok', items: [{
          thread_id: '11111111-1111-4111-8111-111111111111', claimed_at: '2026-11-03T06:00:00.000Z', lane: 'warm', state: 'notice_sent', job_title: 'Sales Associate',
          job_description: '', deferrals_left: 1, natural: true, time_open: true, mid_sha: null,
          chat: [...earlier, { from: 'christy', kind: 'reply', code: slot, voice: 'en' }, { from: 'candidate', kind: 'text', text }],
        } as unknown as ClaimedChat] }),
        chatSettle: async (_t: string, _c: string, kind: string, words: string | null, action: string | null) => { sent.push([kind, words, action]); return { status: 'ok', sent: 'chat' }; },
        chatSettleAgain: async () => { sent.push(['again']); return { status: 'ok', sent: slot }; },
      } as unknown as WhatsappStore,
      dailyTurns: 300,
      knowledgeFor: async () => ({ items: [], payText: null, payItemId: null, website: null, pages: [page('Perks', 'We give free health insurance to employees and their family.')] }),
      chatDeps: { runner: { runDeepseek: async (prompt: string) => {
        asked.push(JSON.parse(prompt) as Record<string, unknown>);
        const a = answers[Math.min(i, answers.length - 1)];
        i += 1;
        return JSON.stringify(a);
      } } as never },
      clock: () => new Date('2026-11-03T06:00:00.000Z'),
    });
    return { asked, sent, outcomes: r.outcomes };
  };
  const fact = 'You get free health insurance for you and your family.';
  it('a question gets the page\'s answer, once, and nothing says the time is agreed', async () => {
    const r = await run('insurance milta hai kya?', [{ action: 'reply', reply: fact, from: ['p1'] }]);
    expect(r.asked[0]!.pages).toMatchObject([{ title: 'Perks' }]);
    expect(r.sent).toEqual([['reply', fact, null]]);
    // A word about the call with it is not said: a page grounds nothing about the call (S6).
    const both = await run('insurance milta hai kya?', [{ action: 'reply', reply: `${fact} Your call is booked for 5 PM.`, from: ['p1'] }]);
    expect(JSON.stringify(both.sent)).toContain('health insurance');
    expect(JSON.stringify(both.sent)).not.toMatch(/booked|5 PM/);
  });
  it('a "yes" the model gives for a question is asked again without yes (N44), with the page still there', async () => {
    const r = await run('insurance milta hai kya?', [{ action: 'yes', reply: 'Great.' }, { action: 'reply', reply: fact, from: ['p1'] }]);
    expect(r.asked).toHaveLength(2);
    expect(r.asked[1]!.pages).toEqual(r.asked[0]!.pages);
    expect(r.sent).toEqual([['reply', fact, null]]);
  });
  it('a message that asked nothing: the open time goes again, never her words from a page', async () => {
    const r = await run('haan bilkul', [{ action: 'reply', reply: fact, from: ['p1'] }]);
    expect(r.sent).toEqual([['again']]);
    expect(r.outcomes).toEqual({ again_bkask_202611041700: 1 });
  });
});
