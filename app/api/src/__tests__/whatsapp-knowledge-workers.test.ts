/**
 * M057 Bot knowledge: how the chat workers read knowledge (spec 3.5 "How the workers fetch knowledge").
 * - One read per claimed Christy thread (never for a chat-limit item) and one per claimed Lexy invite.
 * - A failed, not deployed, thrown or slow read: the turn goes without knowledge, exactly today's input.
 * - The env arm WHATSAPP_KNOWLEDGE_ENABLED="false": the runtime gives the workers no reader, so no read at all.
 * - Default on with no live item: one read per turn and the identical propose input (parity).
 * The runtime is checked through a recording stand-in for the two tick functions; the worker tests use the
 * real ones. Every id and text is invented.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatInput, ChatResult } from '../integrations/whatsapp/chat.js';
import type { LexyChatInput, LexyChatResult } from '../integrations/whatsapp/lexy-chat.js';
import {
  KnowledgeUnreadError,
  knowledgeReader,
  knowledgeUnreadLogDue,
  resetKnowledgeUnreadLog,
  type TurnKnowledge,
} from '../integrations/whatsapp/knowledge.js';
import type { ClaimedChat, ClaimedLexyChat, Json, LexyStore, WhatsappStore } from '../integrations/whatsapp/store.js';

const ticks = vi.hoisted(() => ({ christy: [] as Record<string, unknown>[], lexy: [] as Record<string, unknown>[] }));

vi.mock('../integrations/whatsapp/chat-worker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../integrations/whatsapp/chat-worker.js')>();
  return { ...actual, runChatTick: async (deps: Record<string, unknown>) => { ticks.christy.push(deps); return { claimed: 0, outcomes: {} }; } };
});
vi.mock('../integrations/whatsapp/lexy-chat-worker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../integrations/whatsapp/lexy-chat-worker.js')>();
  return { ...actual, runLexyChatTick: async (deps: Record<string, unknown>) => { ticks.lexy.push(deps); return { claimed: 0, outcomes: {} }; } };
});

const { runChatTick } = await vi.importActual<typeof import('../integrations/whatsapp/chat-worker.js')>('../integrations/whatsapp/chat-worker.js');
const { runLexyChatTick } = await vi.importActual<typeof import('../integrations/whatsapp/lexy-chat-worker.js')>('../integrations/whatsapp/lexy-chat-worker.js');
const { createWhatsappRuntime } = await import('../integrations/whatsapp/runtime.js');

const id = (n: number) => `0e000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = () => new Date('2026-12-23T05:00:00.000Z');
const K: TurnKnowledge = { items: [{ id: id(1), heading: 'location', question: null, text: 'The office is near the metro.' }], payText: null, payItemId: null, website: null };

function claimed(threadId: string, extra: Partial<ClaimedChat> = {}): ClaimedChat {
  return {
    thread_id: threadId, lane: 'warm', state: 'notice_sent', claimed_at: '2026-12-23T04:59:00.000Z', job_title: 'Inside Sales Associate',
    job_description: 'Inside sales.', deferrals_left: 2, chat: [{ from: 'candidate', kind: 'text', text: 'Where is the office?' }], ...extra,
  };
}

function christyStore(items: ClaimedChat[]) {
  const settles: unknown[][] = [];
  const store = {
    chatClaim: async () => ({ status: 'ok', items }),
    chatSettle: async (...a: unknown[]) => { settles.push(a); return { status: 'ok', sent: 'chat' } as Json; },
  } as unknown as WhatsappStore;
  return { store, settles };
}

async function christyRun(knowledgeFor?: (threadId: string) => Promise<TurnKnowledge | undefined>) {
  const inputs: ChatInput[] = [];
  const logs: [string, Record<string, unknown>][] = [];
  const { store, settles } = christyStore([claimed(id(10))]);
  await runChatTick({
    store, dailyTurns: 300, clock: NOW,
    propose: async (input: ChatInput): Promise<ChatResult> => { inputs.push(input); return { kind: 'reply', text: 'It is near the metro.' }; },
    log: (e, f) => logs.push([e, f]),
    ...(knowledgeFor ? { knowledgeFor } : {}),
  });
  return { inputs, settles, logs };
}

describe('M057 workers: one read per turn, parity on any failure', () => {
  it('one knowledge read per Christy turn, none for a limit item', async () => {
    const reads: string[] = [];
    const inputs: ChatInput[] = [];
    const { store } = christyStore([claimed(id(11)), claimed(id(12), { limit: true }), claimed(id(13))]);
    await runChatTick({
      store, dailyTurns: 300, clock: NOW,
      knowledgeFor: async (t) => { reads.push(t); return K; },
      propose: async (input: ChatInput): Promise<ChatResult> => { inputs.push(input); return { kind: 'reply', text: 'Near the metro.' }; },
    });
    expect(reads).toEqual([id(11), id(13)]);
    expect(inputs.map((i) => i.knowledge)).toEqual([K, K]);
  });

  it('a failed or not deployed read gives today\'s input', async () => {
    resetKnowledgeUnreadLog();
    const today = await christyRun();
    expect(today.inputs[0]).not.toHaveProperty('knowledge');
    for (const answer of [{ status: 'db_error' }, { status: 'not_deployed' }, { status: 'not_found' }, null]) {
      const run = await christyRun(knowledgeReader(async () => answer as unknown as Json));
      expect(run.inputs).toEqual(today.inputs);
      expect(run.settles).toEqual(today.settles);
      expect(run.logs).toEqual([['whatsapp_chat_knowledge_unread', { code: answer === null ? 'bad_answer' : answer.status }]]);
    }
    const threw = await christyRun(async () => { throw new Error('network'); });
    expect(threw.inputs).toEqual(today.inputs);
    expect(threw.logs).toEqual([['whatsapp_chat_knowledge_unread', { code: 'threw' }]]);
    // A read that hangs is given up after the timeout; the turn goes as today.
    const slow = await christyRun(knowledgeReader(() => new Promise<Json>(() => undefined), 20));
    expect(slow.inputs).toEqual(today.inputs);
    expect(slow.logs).toEqual([['whatsapp_chat_knowledge_unread', { code: 'timeout' }]]);
    // The area switched off by an admin answers enabled false: no knowledge and nothing logged.
    const off = await christyRun(knowledgeReader(async () => ({ status: 'ok', enabled: false, pay_allowed: false, website: null, items: [] })));
    expect([off.inputs, off.logs]).toEqual([today.inputs, []]);
    expect(new KnowledgeUnreadError('Bad Code!').code).toBe('bad_answer');
  });

  it('no knowledgeFor (env arm "false"): no read at all and identical propose input', async () => {
    const without = await christyRun();
    const undef = await christyRun(async () => undefined);
    expect(undef.inputs).toEqual(without.inputs);
    expect(undef.settles).toEqual(without.settles);

    // The runtime: "false" gives the workers no reader; unset (the default) and "true" give one each. Fix round
    // (review minor 4): FALSE, 0, off and no (trimmed, any case) switch it off too; anything else is on.
    const forThread = vi.fn(async (): Promise<Json> => ({ status: 'ok', enabled: true, pay_allowed: false, website: null, items: [] }));
    const forInvite = vi.fn(async (): Promise<Json> => ({ status: 'ok', enabled: true, pay_allowed: false, website: null, items: [] }));
    const env = {
      WHATSAPP_ENABLED: 'true', WHATSAPP_CHAT_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-invented-one',
      WHATSAPP_PHONE_NUMBER_ID: '100000000001',
    } as NodeJS.ProcessEnv;
    const runtime = (extra: NodeJS.ProcessEnv) => createWhatsappRuntime({
      env: { ...env, ...extra },
      store: new Proxy({}, { get: () => async () => ({ status: 'ok', items: [] }) }) as unknown as WhatsappStore,
      lexyStore: new Proxy({}, { get: () => async () => ({ status: 'not_deployed', items: [] }) }) as unknown as LexyStore,
      lexyPreflight: null,
      lexyBooking: () => ({ publicOn: false, bookUrl: null, requireR1Stage: false }),
      client: { sendTemplate: vi.fn(), sendReply: vi.fn() } as never,
      knowledgeStore: { forThread, forInvite },
    })!;
    for (const [value, armed] of [
      ['false', false], [undefined, true], ['true', true], ['FALSE', false], ['0', false], ['off', false], ['No', false],
      [' false ', false], ['', true], ['1', true], ['yes', true],
    ] as const) {
      ticks.christy.length = 0;
      ticks.lexy.length = 0;
      const rt = runtime(value === undefined ? {} : { WHATSAPP_KNOWLEDGE_ENABLED: value });
      await rt.tickAll();
      await rt.stop();
      expect([value, typeof ticks.christy[0]?.knowledgeFor]).toEqual([value, armed ? 'function' : 'undefined']);
      expect([value, typeof ticks.lexy[0]?.knowledgeFor]).toEqual([value, armed ? 'function' : 'undefined']);
    }
    expect(forThread).not.toHaveBeenCalled();
    // The runtime's reader is one RPC by thread (Christy) and by invite (Lexy).
    const christyReader = ticks.christy[0].knowledgeFor as (t: string) => Promise<TurnKnowledge | undefined>;
    const lexyReader = ticks.lexy[0].knowledgeFor as (t: string) => Promise<TurnKnowledge | undefined>;
    expect(await christyReader(id(20))).toBeUndefined();
    expect(await lexyReader(id(21))).toBeUndefined();
    expect(forThread.mock.calls).toEqual([[id(20)]]);
    expect(forInvite.mock.calls).toEqual([[id(21)]]);
  });

  it('fix round (review minor 9): not_deployed is logged at most once a minute per worker; other codes every time', async () => {
    resetKnowledgeUnreadLog();
    let t = Date.parse('2026-12-23T05:00:00.000Z');
    const logs: [string, Record<string, unknown>][] = [];
    const { store } = christyStore([claimed(id(14)), claimed(id(15))]);
    const tick = (answer: Json) => runChatTick({
      store, dailyTurns: 300, clock: () => new Date(t), log: (e, f) => logs.push([e, f]),
      knowledgeFor: knowledgeReader(async () => answer),
      propose: async (): Promise<ChatResult> => ({ kind: 'reply', text: 'Near the metro.' }),
    });
    await tick({ status: 'not_deployed' });
    t += 30_000;
    await tick({ status: 'not_deployed' });
    expect(logs).toEqual([['whatsapp_chat_knowledge_unread', { code: 'not_deployed' }]]);
    t += 31_000;
    await tick({ status: 'not_deployed' });
    expect(logs.length).toBe(2);
    await tick({ status: 'db_error' });
    expect(logs.slice(2)).toEqual([['whatsapp_chat_knowledge_unread', { code: 'db_error' }], ['whatsapp_chat_knowledge_unread', { code: 'db_error' }]]);
    expect(knowledgeUnreadLogDue('whatsapp_lexy_chat_knowledge_unread', 'not_deployed', t)).toBe(true);
    expect(knowledgeUnreadLogDue('whatsapp_lexy_chat_knowledge_unread', 'not_deployed', t + 1)).toBe(false);
    resetKnowledgeUnreadLog();
  });

  it('default on with no live item: one read per turn and identical propose input (parity)', async () => {
    const reads: string[] = [];
    const noItems = knowledgeReader(async (t) => { reads.push(t); return { status: 'ok', enabled: true, pay_allowed: false, website: null, job_mapping_id: null, items: [] }; });
    const today = await christyRun();
    const on = await christyRun(noItems);
    expect(reads).toEqual([id(10)]);
    expect(on.inputs).toEqual(today.inputs);
    expect(on.settles).toEqual(today.settles);
    expect(on.logs).toEqual([]);
    // Pay allowed and a pay item only: still nothing new in the input of a turn that does not ask about pay
    // (the model never gets pay); the field rides along and chat.ts proves the bytes are identical.
    const payOnly = await christyRun(knowledgeReader(async () => ({
      status: 'ok', enabled: true, pay_allowed: true, website: null,
      items: [{ id: id(30), heading: 'pay', question: null, text: 'Fixed pay is 4.5 LPA.', is_pay: true }],
    })));
    expect(payOnly.inputs[0].knowledge).toEqual({ items: [], payText: 'Fixed pay is 4.5 LPA.', payItemId: id(30), website: null });
  });

  it('Lexy reads by invite id and passes knowledge', async () => {
    const item = (n: number): ClaimedLexyChat => ({
      thread_id: id(40 + n), invite_id: id(60 + n), claimed_at: '2026-12-23T04:59:00.000Z', job_title: 'Inside Sales Associate', job_description: '',
      invite_status: 'not_booked', approved_answers: [], chat: [{ from: 'candidate', kind: 'text', text: 'Where is the office?' }],
    } as ClaimedLexyChat);
    const run = async (knowledgeFor?: (inviteId: string) => Promise<TurnKnowledge | undefined>) => {
      const inputs: LexyChatInput[] = [];
      const logs: [string, Record<string, unknown>][] = [];
      const store = {
        chatClaim: async () => ({ status: 'ok', items: [item(1), item(2)] }),
        chatSettle: async () => ({ status: 'ok', sent: 'chat' }),
      } as unknown as LexyStore;
      await runLexyChatTick({
        store, dailyTurns: 300, clock: NOW, log: (e, f) => logs.push([e, f]),
        propose: async (input: LexyChatInput): Promise<LexyChatResult> => { inputs.push(input); return { kind: 'reply', text: 'Near the metro.' }; },
        ...(knowledgeFor ? { knowledgeFor } : {}),
      });
      return { inputs, logs };
    };
    const reads: string[] = [];
    const withK = await run(async (inviteId) => { reads.push(inviteId); return K; });
    expect(reads).toEqual([id(61), id(62)]);
    expect(withK.inputs.map((i) => i.knowledge)).toEqual([K, K]);
    const today = await run();
    expect(today.inputs[0]).not.toHaveProperty('knowledge');
    const failed = await run(knowledgeReader(async () => ({ status: 'db_error' })));
    expect(failed.inputs).toEqual(today.inputs);
    expect(failed.logs).toEqual([['whatsapp_lexy_chat_knowledge_unread', { code: 'db_error' }], ['whatsapp_lexy_chat_knowledge_unread', { code: 'db_error' }]]);
  });
});

const LIVE_PAGES = { status: 'ok', enabled: true, pages: [{ id: id(70), title: 'Who we are', text: 'We started in 2014.', one_job: false, source_id: id(71) }] };

describe('M067 (S25): the runtime reads sections only while Sources is armed', () => {
  beforeEach(() => { ticks.christy.length = 0; ticks.lexy.length = 0; resetKnowledgeUnreadLog(); });
  function runtime(extra: NodeJS.ProcessEnv, sourceAnswer: () => Promise<Record<string, unknown>> = async () => LIVE_PAGES) {
    const notes = async () => ({ status: 'ok', enabled: true, pay_allowed: false, website: null, items: [] });
    const sourceTurns = { forThread: vi.fn(sourceAnswer), forInvite: vi.fn(sourceAnswer) };
    const rt = createWhatsappRuntime({
      env: { WHATSAPP_ENABLED: 'true', WHATSAPP_CHAT_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'invented', WHATSAPP_PHONE_NUMBER_ID: '100000000001', ...extra } as NodeJS.ProcessEnv,
      store: new Proxy({}, { get: () => async () => ({ status: 'ok', items: [] }) }) as unknown as WhatsappStore,
      lexyStore: new Proxy({}, { get: () => async () => ({ status: 'not_deployed', items: [] }) }) as unknown as LexyStore,
      lexyPreflight: null, lexyBooking: () => ({ publicOn: false, bookUrl: null, requireR1Stage: false }),
      client: { sendTemplate: vi.fn(), sendReply: vi.fn() } as never, knowledgeStore: { forThread: notes, forInvite: notes }, sourceTurns,
      sources: { store: { checkClaim: async () => ({ ok: true, items: [] }) }, queue: { check: async () => undefined } } as never,
    })!;
    return { rt, sourceTurns };
  }
  const readOf = (deps: Record<string, unknown> | undefined) => deps?.knowledgeFor as ((x: string) => Promise<TurnKnowledge | undefined>) | undefined;
  it('server switch unset or off, or Knowledge off: no section is ever read', async () => {
    for (const extra of [{}, { WHATSAPP_SOURCES_ENABLED: 'false' }, { WHATSAPP_SOURCES_ENABLED: 'true', WHATSAPP_KNOWLEDGE_ENABLED: 'false' }]) {
      const { rt, sourceTurns } = runtime(extra);
      await rt.tickAll(); await rt.stop();
      for (const deps of [ticks.christy.at(-1), ticks.lexy.at(-1)]) expect(await readOf(deps)?.('x')).toBeUndefined();
      expect(sourceTurns.forThread).not.toHaveBeenCalled();
      expect(sourceTurns.forInvite).not.toHaveBeenCalled();
    }
  });
  it('switch on: Christy reads by thread, Lexy by invite, once per turn', async () => {
    const { rt, sourceTurns } = runtime({ WHATSAPP_SOURCES_ENABLED: 'true' });
    await rt.tickAll(); await rt.stop();
    expect((await readOf(ticks.christy.at(-1))!('thread'))!.pages).toHaveLength(1);
    expect((await readOf(ticks.lexy.at(-1))!('invite'))!.pages).toHaveLength(1);
    expect(sourceTurns.forThread.mock.calls).toEqual([['thread']]);
    expect(sourceTurns.forInvite.mock.calls).toEqual([['invite']]);
  });
  it('a failed read logs the bot\'s event with the code alone', async () => {
    const { rt } = runtime({ WHATSAPP_SOURCES_ENABLED: 'true' }, async () => { throw new Error('https://private.example'); });
    await rt.tickAll(); await rt.stop();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => { lines.push(String(line)); });
    await readOf(ticks.christy.at(-1))!('thread');
    await readOf(ticks.lexy.at(-1))!('invite');
    spy.mockRestore();
    expect(lines.map((l) => [JSON.parse(l).error_category, JSON.parse(l).error_type])).toEqual([['whatsapp_chat_sources_unread', 'threw'], ['whatsapp_lexy_chat_sources_unread', 'threw']]);
    expect(lines.join('')).not.toContain('private');
  });
});
