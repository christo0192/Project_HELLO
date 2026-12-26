/**
 * M066 "Natural chat", the API side without a database (rulings N2 to N4, N6 to N9, N11, N13, N15, N22): what a
 * short typed answer says, the inbound object, the words each code was sent with, the claim and settle swap, the
 * ticks, and both workers on `superseded`. The whole path on real rows is whatsapp-natural-e2e.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callStatusFor, mayPromiseCall, proposeChatReply, type ChatInput } from '../integrations/whatsapp/chat.js';
import { allowedFor, runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { createWhatsappClient } from '../integrations/whatsapp/client.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import { runKnowledgeTry } from '../integrations/whatsapp/knowledge-try.js';
import { proposeLexyReply } from '../integrations/whatsapp/lexy-chat.js';
import { runLexyChatTick } from '../integrations/whatsapp/lexy-chat-worker.js';
import { readNatural } from '../integrations/whatsapp/natural-read.js';
import { createTickMemory, TICK_MEMORY } from '../integrations/whatsapp/natural-ticks.js';
import { NATURAL_WAKE_MS, wakeChatAfterQuiet, withNaturalLexyTurns, withNaturalTurns } from '../integrations/whatsapp/natural-turns.js';
import { panelMessages, parseRolePayload, renderReply } from '../integrations/whatsapp/render.js';
import { createWhatsappRuntime, showTypingWith } from '../integrations/whatsapp/runtime.js';
import { runSenderTick, sha256Hex } from '../integrations/whatsapp/sender.js';
import { createSupabaseWhatsappStore, voicesOf, type ClaimedChat, type ClaimedLexyChat, type LexyStore, type WhatsappStore } from '../integrations/whatsapp/store.js';
import * as texts from '../integrations/whatsapp/texts-natural.js';
import { createWhatsappWebhookRouter } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, signMetaWebhook } from './support/fake-meta-whatsapp.js';

const THREAD = '11111111-1111-4111-8111-111111111111';
const INVITE = '22222222-2222-4222-8222-222222222222';
const MESSAGE = '33333333-3333-4333-8333-333333333333';
const PHONE_ID = '1234500077';
const SECRET = 'app-secret-invented-unit';
const AT = '2026-12-26T06:00:00.000Z';

describe('N6, N7, N11: what a short typed answer says', () => {
  const table: Array<[string, ReturnType<typeof readNatural>]> = [
    ['yes', { ans: 'yes', plain: true }], ['Yes!', { ans: 'yes', plain: true }], ['yeah', { ans: 'yes', plain: true }], ['yep', { ans: 'yes', plain: true }],
    ['yes please', { ans: 'yes', plain: true }],
    ['haan', { ans: 'yes' }], ['haan call then', { ans: 'yes', call: true }], ['sure', { ans: 'yes' }],
    ['ok', { ans: 'ok' }], ['okay', { ans: 'ok' }], ['ok done', { ans: 'ok' }], ['ok thanks', { ans: 'ok' }], ['theek hai', { ans: 'ok' }],
    ['call me', { ans: 'want' }], ['call me now', { ans: 'want' }], ['I am interested', { ans: 'want' }],
    ['no', { ans: 'no' }], ['nahi', { ans: 'no' }], ['no thanks', { ans: 'no' }], ['no no', { ans: 'no' }],
    ['not interested', { ans: 'not_int' }],
    ['yes?', { ans: 'thumb' }], ['\u{1F44D}', { ans: 'thumb' }], ['\u{1F44D}\u{1F3FD}', { ans: 'thumb' }],
    ['1', { role: 'a' }], ['2.', { role: 'b' }], ['option 3', { role: 'c' }], ['4', {}],
    // Never an answer: the chat reads these.
    ['yes but after 6', {}], ['but after 6', {}], ['ok but not today', {}], ['good morning', {}], ['in a meeting, call after 1 hour', {}],
    ['not before 6', {}], ['9 to 6?', {}], ['no problem', {}], ['ok what is the salary?', {}], ['', {}], ['?', {}],
    // STOP and "tomorrow" keep today's own way.
    ['stop', {}], ['STOP', {}], ['tomorrow', {}],
  ];
  it.each(table)('%j', (text, read) => {
    expect(readNatural(text)).toEqual(read);
  });
  it('never throws, and long text says nothing', () => {
    expect(readNatural(undefined as unknown as string)).toEqual({});
    expect(readNatural(`yes ${'and then '.repeat(400)}`)).toEqual({});
  });
});

const body = (message: Record<string, unknown>) => metaInboundBody(PHONE_ID, '919999208001', { timestamp: '1798264800', ...message } as never);
const wam = (n: number) => `wamid.in.unit.${n}`;

describe('N13: the inbound object', () => {
  const inputs: Record<string, unknown>[] = [
    { id: wam(1), type: 'text', text: { body: 'yes' } },
    { id: wam(2), type: 'audio', audio: { id: 'm1' } },
    { id: wam(3), type: 'image', image: { id: 'm2' } },
    { id: wam(4), type: 'location', location: {} },
    { id: wam(5), type: 'reaction', reaction: { message_id: 'wamid.out.1', emoji: '\u{1F44D}' } },
    { id: wam(6), type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `wa1:roleb:${THREAD}`, title: '2. Sales' } } },
  ];
  it('off: byte for byte today, no nat and no raw ids', () => {
    for (const i of inputs) {
      const today = parseWebhook(body(i), PHONE_ID);
      expect(JSON.stringify(parseWebhook(body(i), PHONE_ID, null, false))).toBe(JSON.stringify(today));
      expect(JSON.stringify(today)).not.toContain('"nat"');
      expect(today.rawIds).toBeUndefined();
    }
  });
  it('on: the same item plus nat; the raw id only beside it, never inside', () => {
    const nat = inputs.map((i) => {
      const { thread_hint: _a, ...today } = parseWebhook(body(i), PHONE_ID).messages[0]!;
      const p = parseWebhook(body(i), PHONE_ID, null, true);
      const { nat: got, thread_hint: _b, ...rest } = p.messages[0]!;
      expect(rest).toEqual(today);
      expect(JSON.stringify(p.messages)).not.toContain('wamid.');
      expect([...p.rawIds!.values()]).toEqual(i.type === 'reaction' ? [] : [i.id]);
      return got;
    });
    expect(nat).toEqual([
      { v: 1, ans: 'yes', plain: true }, { v: 1, mtype: 'voice' }, { v: 1, mtype: 'file' }, { v: 1, mtype: 'other' },
      { v: 1, ans: 'thumb', on_sha: sha256Hex('wamid.out.1') }, { v: 1, role: 'b', pick: true },
    ]);
    expect(parseWebhook(body(inputs[5]!), PHONE_ID, null, true).messages[0]!.thread_hint).toBe(THREAD);
  });
  it('a role payload names one of three applications and nothing else', () => {
    expect(parseRolePayload(`wa1:rolea:${THREAD}`)).toEqual({ role: 'a', threadId: THREAD });
    for (const bad of [`wa1:roled:${THREAD}`, 'wa1:rolea:x', `wa1:yes:${THREAD}`, null, 7]) expect(parseRolePayload(bad)).toBeNull();
  });
});

describe('N8, N22: the words of each code', () => {
  it('without a voice every old code renders as today; with one, only the three fallback codes change', () => {
    expect(renderReply('fallback', null)).toEqual(renderReply('fallback', null, null, { voice: null }));
    expect(renderReply('fallback', null)!.body).toContain('I can only read the buttons');
    expect(renderReply('fallback', null, null, { voice: 'en' })).toEqual({ kind: 'text', body: texts.NATURAL_FALLBACK });
    expect(renderReply('fallback_buttons', null, null, { voice: 'en' })).toMatchObject({ kind: 'buttons', body: texts.NATURAL_FALLBACK_COLD });
    expect(renderReply('lexy_fallback', null, null, { voice: 'en' })).toEqual({ kind: 'text', body: texts.NATURAL_FALLBACK });
    for (const code of ['yes_hours', 'stop', 'handoff', 'confirm_no', 'lexy_unknown']) {
      expect(renderReply(code, null, null, { voice: 'en' }), code).toEqual(renderReply(code, null));
    }
  });
  it('every nat_ code of the database has words; an unknown one renders nothing', () => {
    const sql = readFileSync(resolve(__dirname, '../../../supabase/migrations/0260_whatsapp_natural_chat.sql'), 'utf8');
    const codes = [...new Set([...sql.matchAll(/'(nat_[a-z_]+)'/g)].map((m) => m[1]!))].filter((c) => !['nat_quiet', 'nat_held', 'nat_media_again', 'nat_role', 'nat_role_act', 'nat_chat'].includes(c));
    expect(codes.length).toBeGreaterThanOrEqual(12);
    for (const code of codes) expect(renderReply(code, null), `0260 sends ${code}`).not.toBeNull();
    expect(renderReply('nat_unknown', null)).toBeNull();
    expect(sql).toContain(texts.NATURAL_WHICH_ROLE);
  });
  it('N9: "which one" keeps the full titles in the text and at most 20 characters on a button', () => {
    const t = `${texts.NATURAL_WHICH_ROLE}\n1. Inside Sales Associate, Enterprise\n2. Advisor`;
    expect(renderReply('nat_role', null, t)).toMatchObject({
      kind: 'buttons', body: t, buttons: [{ label: '1. Inside Sales Asso', choice: 'rolea' }, { label: '2. Advisor', choice: 'roleb' }],
    });
    expect(renderReply('nat_role', null, '')).toBeNull();
  });
  it('W21: every new text is plain ASCII, says "confirmed 2026-12-26" in the source, and names no pay figure and no AI', () => {
    const lines = readFileSync(resolve(__dirname, '../integrations/whatsapp/texts-natural.ts'), 'utf8').split('\n');
    const consts = lines.flatMap((l, i) => (/^export const NATURAL_[A-Z_]+\s*=/.test(l) && !l.includes('_STATUS') ? [i] : []));
    expect(consts).toHaveLength(texts.NATURAL_CANDIDATE_TEXTS.length);
    for (const i of consts) expect(lines[i - 1], lines[i]).toContain('confirmed 2026-12-26');
    for (const t of texts.NATURAL_CANDIDATE_TEXTS) {
      expect(t).toMatch(/^[\x20-\x7e]+$/);
      expect(t).not.toMatch(/\bAI\b|assistant|salary|\bRs\b|--/i);
    }
  });
  it('the staff panel shows each message in the words it was sent with', () => {
    const raw = [{ id: MESSAGE, at: AT, from: 'christy', kind: 'reply', code: 'fallback', text: null, status: 'sent' }];
    const show = (ctx: object) => JSON.stringify(panelMessages(raw, 'warm', null, 'Inside Sales', null, ctx));
    expect(show({ voices: { [MESSAGE]: 'en' } })).toContain("Sorry, I didn't get that");
    expect(show({ voices: {} })).toContain('I can only read the buttons');
    expect(show({})).toContain('I can only read the buttons');
    expect(voicesOf({ [MESSAGE]: 'en', x: 'en', [THREAD]: 'loud' })).toEqual({ [MESSAGE]: 'en' });
    expect(voicesOf(null)).toEqual({});
  });
});

const cfg = (over: Record<string, string> = {}) => loadWhatsappConfig({
  WHATSAPP_ENABLED: 'true', WHATSAPP_CHAT_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-invented-unit', WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
  WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: 'verify-token-invented-unit', WHATSAPP_BASE_URL: 'http://127.0.0.1:9', ...over,
} as NodeJS.ProcessEnv);

describe('N8, N13: the sender', () => {
  const settled: unknown[][] = [];
  const run = async (natural: boolean, naturalVoices: WhatsappStore['naturalVoices'], code = 'fallback') => {
    const sent: unknown[] = [];
    settled.length = 0;
    const claimed = { message_id: MESSAGE, thread_id: THREAD, purpose: 'reply', lane: 'warm', phone_e164: '+919999208001', reply_code: code, name: null, job_title: null, text: null };
    await runSenderTick({
      store: {
        claim: async () => ({ status: 'ok', items: [claimed] }), settle: async (...a: unknown[]) => { settled.push(a); return { status: 'ok' }; }, heartbeat: async () => ({ status: 'ok' }), naturalVoices,
      } as unknown as WhatsappStore,
      client: { sendReply: async (_to: string, _t: string, r: unknown) => { sent.push(r); return { ok: true, messageId: 'wamid.out.unit' }; } } as never,
      config: () => cfg(natural ? { WHATSAPP_NATURAL_ENABLED: 'true' } : {}),
      firstMessagesActive: () => false,
      planScope: () => ({}) as never,
      clock: () => new Date(AT),
    });
    return sent;
  };
  it("off: no voice is read and today's words go; on: one read, the new words; a failed read: today's words", async () => {
    const read = vi.fn(async () => ({ [MESSAGE]: 'en' as const }));
    expect(await run(false, read)).toEqual([renderReply('fallback', null)]);
    expect(read).not.toHaveBeenCalled();
    expect(await run(true, read)).toEqual([{ kind: 'text', body: texts.NATURAL_FALLBACK }]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await run(true, async () => { throw new Error('x'); })).toEqual([renderReply('fallback', null)]);
  });
  it('N80: "are you not interested?" waits when the voices cannot be read, and goes in its own words after that', async () => {
    const fail = async () => { throw new Error('x'); };
    expect(await run(true, fail, 'confirm_no')).toEqual([]);
    expect(settled.map((s) => s.slice(0, 5))).toEqual([[MESSAGE, 'failed', null, 'voice_unread', 'transient']]);
    expect(await run(true, async () => ({ [MESSAGE]: 'hi' as const }), 'confirm_no')).toEqual([renderReply('confirm_no', null, null, { voice: 'hi' } as never)]);
    expect(await run(false, fail, 'confirm_no')).toEqual([renderReply('confirm_no', null)]);
    // The store: a database without the function answers {}, a failed read throws.
    const store = (error: unknown) => createSupabaseWhatsappStore({ rpc: async () => ({ data: null, error }) } as never);
    expect(await store({ code: 'PGRST202', message: 'Could not find the function' }).naturalVoices!([MESSAGE])).toEqual({});
    await expect(store({ code: '57014', message: 'canceling statement' }).naturalVoices!([MESSAGE])).rejects.toThrow('voices_unread');
  });
});

describe('N15: ticks and typing', () => {
  it('a raw id is taken once, forgotten after 15 minutes, and at most 2,000 are kept', () => {
    const m = createTickMemory();
    m.remember(new Map([['a'.repeat(64), wam(1)]]), 0);
    expect(m.take('a'.repeat(64), 1000)).toBe(wam(1));
    expect(m.take('a'.repeat(64), 1000)).toBeNull();
    m.remember(new Map([['b'.repeat(64), wam(2)]]), 0);
    expect(m.take('b'.repeat(64), TICK_MEMORY.keepMs + 1)).toBeNull();
    m.remember(new Map(Array.from({ length: 2_100 }, (_, i) => [`h${i}`, wam(i)])), 5);
    expect(m.size()).toBe(2_000);
    expect(m.take('h0', 6)).toBeNull();
    expect(m.take('h2099', 6)).toBe(wam(2099));
    expect(m.take(null, 6)).toBeNull();
  });
  it('one request with read and typing; an error, a refusal or no id is false and never throws', async () => {
    const calls: unknown[] = [];
    const client = (f: () => Promise<{ status: number; json(): Promise<unknown> }>) =>
      createWhatsappClient(cfg(), { fetch: async (_url, init) => { calls.push(JSON.parse(init.body)); return f(); } });
    const answer = (status: number) => async () => ({ status, json: async () => ({}) });
    expect(await client(answer(200)).showTyping!(wam(9))).toBe(true);
    expect(calls).toEqual([{ messaging_product: 'whatsapp', status: 'read', message_id: wam(9), typing_indicator: { type: 'text' } }]);
    expect(await client(answer(500)).showTyping!(wam(9))).toBe(false);
    expect(await client(async () => { throw new Error('down'); }).showTyping!(wam(9))).toBe(false);
    expect(await client(answer(200)).showTyping!('')).toBe(false);
    expect(calls).toHaveLength(3);
  });
  it('gives up after 2 seconds', async () => {
    vi.useFakeTimers();
    const c = createWhatsappClient(cfg(), { fetch: (_u, init) => new Promise((_r, reject) => { init.signal.addEventListener('abort', () => reject(new Error('aborted'))); }) });
    const done = c.showTyping!(wam(9));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await done).toBe(false);
  });
  it('is not awaited, logs a code only, never throws', async () => {
    const m = createTickMemory();
    m.remember(new Map([['c'.repeat(64), wam(3)]]), Date.parse(AT));
    const logs: unknown[] = [];
    const typed: string[] = [];
    const show = showTypingWith({ showTyping: async (id) => { typed.push(id); return false; } }, m, () => new Date(AT), (e, f) => logs.push([e, f]));
    show('c'.repeat(64)); show('c'.repeat(64)); show(null);
    await new Promise((r) => setImmediate(r));
    expect(typed).toEqual([wam(3)]);
    expect(logs).toEqual([['whatsapp_typing_not_sent', {}]]);
    m.remember(new Map([['c'.repeat(64), wam(3)]]), Date.parse(AT));
    expect(() => showTypingWith({ showTyping: () => { throw new Error('x'); } }, m, () => new Date(AT), () => undefined)('c'.repeat(64))).not.toThrow();
  });
});

describe('N3, N4, N13: the claim and settle swap', () => {
  const base = () => {
    const calls: unknown[][] = [];
    const old = (name: string) => async (...a: unknown[]) => { calls.push([name, ...a]); return { status: 'ok', sent: 'old', items: [] }; };
    return { calls, store: { chatClaim: old('chatClaim'), chatSettle: old('chatSettle'), chatSettleTap: old('chatSettleTap'), chatSettleBook: old('chatSettleBook') } as unknown as WhatsappStore };
  };
  it('a store without the new calls is returned as it is', () => {
    const { store } = base();
    expect(withNaturalTurns(store, () => undefined)).toBe(store);
  });
  it('before 0260 is applied (`not_deployed`) the functions of the day are called with the same arguments', async () => {
    const { store, calls } = base();
    const s = withNaturalTurns({ ...store, naturalClaim: async () => ({ status: 'not_deployed', items: [] }), naturalSettle: async () => ({ status: 'not_deployed' }) }, () => undefined);
    await s.chatClaim(AT, 5, 300);
    await s.chatSettle(THREAD, AT, 'reply', 'Hello.', null, AT);
    await s.chatSettleTap!(THREAD, AT, 'offer_now', null, null, AT);
    await s.chatSettleBook!(THREAD, AT, 'none', null, false, AT);
    expect(calls).toEqual([
      ['chatClaim', AT, 5, 300], ['chatSettle', THREAD, AT, 'reply', 'Hello.', null, AT],
      ['chatSettleTap', THREAD, AT, 'offer_now', null, null, AT], ['chatSettleBook', THREAD, AT, 'none', null, false, AT],
    ]);
  });
  it('settles go through the wrapper; `again` wakes the loop once; the call that took place becomes the state', async () => {
    const { store, calls } = base();
    const settled: unknown[][] = [];
    let woken = 0;
    const item = { thread_id: THREAD, claimed_at: AT, state: 'waiting', natural: true, call: 'done' } as unknown as ClaimedChat;
    const s = withNaturalTurns({
      ...store,
      naturalClaim: async () => ({ status: 'ok', items: [item, { ...item, call: 'ended' }, { ...item, call: 'none' }, { ...item, natural: false }, { ...item, call: 'held' }] }),
      naturalSettle: async (...a: unknown[]) => { settled.push(a); return { status: 'superseded', again: true }; },
    } as unknown as WhatsappStore, () => { woken += 1; });
    expect((await s.chatClaim(AT, 5, 300)).items.map((i) => i.state)).toEqual(['call_done', 'call_ended', 'waiting', 'waiting', 'call_held']);
    expect(await s.chatSettle(THREAD, AT, 'reply', 'Hello.', null, AT)).toMatchObject({ status: 'superseded' });
    expect(settled).toEqual([[THREAD, AT, 'chat', { kind: 'reply', text: 'Hello.', action: null }, AT]]);
    expect(woken).toBe(1);
    expect(calls).toEqual([]);
  });
  it('N2: Lexy settles with her own arguments', async () => {
    const settled: unknown[][] = [];
    const s = withNaturalLexyTurns({
      chatClaim: async () => ({ status: 'ok', items: [] }), chatSettle: async () => ({ status: 'old' }), naturalClaim: async () => ({ status: 'ok', items: [] }),
      naturalSettle: async (...a: unknown[]) => { settled.push(a); return { status: 'ok', sent: 'chat' }; },
    } as unknown as LexyStore, () => undefined);
    await s.chatSettle(THREAD, AT, 'unknown', 'I do not know.', null, 'pay', AT, false, 'lexy_unknown', true);
    expect(settled).toEqual([[THREAD, AT, 'lexy', { kind: 'unknown', text: 'I do not know.', action: null, topic: 'pay', fixed: false, fixed_code: 'lexy_unknown', new_link: true }, AT]]);
  });
  it('the quiet wake fires after 4.1 s', () => {
    vi.useFakeTimers();
    const w = vi.fn();
    wakeChatAfterQuiet(w);
    vi.advanceTimersByTime(NATURAL_WAKE_MS - 1); expect(w).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(w).toHaveBeenCalledTimes(1);
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('N4: the workers on `superseded`', () => {
  const chatItem = (over: Partial<ClaimedChat> = {}): ClaimedChat => ({
    thread_id: THREAD, claimed_at: AT, lane: 'warm', state: 'waiting', first_name: 'Asha', job_title: 'Inside Sales', job_description: 'Work from office in Pune.',
    chat: [{ from: 'christy', kind: 'template', code: 'warm' }, { from: 'candidate', kind: 'text', text: 'what are the hours?' }],
    approved_answers: [], natural: true, mid_sha: 'd'.repeat(64), ...over,
  } as unknown as ClaimedChat);
  const christy = async (item: ClaimedChat, proposal: unknown) => {
    const settles: string[] = [];
    const typed: unknown[] = [];
    const settle = (name: string) => async (_t: string, _c: string, kind: string) => { settles.push(`${name}:${kind}`); return { status: 'superseded' }; };
    const r = await runChatTick({
      store: { chatClaim: async () => ({ status: 'ok', items: [item] }), chatSettle: settle('chat'), chatSettleTap: settle('tap'), chatSettleBook: settle('book') } as unknown as WhatsappStore,
      dailyTurns: 300, tapEnabled: true, bookEnabled: true, propose: async () => proposal as never, showTyping: (s) => typed.push(s), clock: () => new Date(AT),
    });
    return { settles, outcomes: r.outcomes, typed };
  };
  it('Christy: one settle, nothing after it, in every way a turn ends', async () => {
    for (const p of [{ kind: 'reply', text: 'Ten to seven.' }, { kind: 'handoff', code: 'x' }, { kind: 'confirm', action: 'no' }, { kind: 'fallback', code: 'x' }, { kind: 'offer_now' }]) {
      const r = await christy(chatItem(), p);
      expect(r.settles, JSON.stringify(p)).toHaveLength(1);
      expect(r.outcomes, JSON.stringify(p)).toEqual({ superseded: 1 });
    }
  });
  it('ticks once per real turn, only for a natural item', async () => {
    expect((await christy(chatItem(), { kind: 'reply', text: 'Ten to seven.' })).typed).toEqual(['d'.repeat(64)]);
    expect((await christy(chatItem({ natural: false }), { kind: 'reply', text: 'Ten to seven.' })).typed).toEqual([]);
  });
  it('Lexy: the same', async () => {
    const settles: string[] = [];
    const typed: unknown[] = [];
    const item = {
      thread_id: THREAD, invite_id: INVITE, claimed_at: AT, invite_status: 'not_booked', job_title: 'Inside Sales', job_description: 'x', approved_answers: [],
      natural: true, mid_sha: 'e'.repeat(64), chat: [{ from: 'candidate', kind: 'text', text: 'is it online?' }],
    } as unknown as ClaimedLexyChat;
    const r = await runLexyChatTick({
      store: { chatClaim: async () => ({ status: 'ok', items: [item] }), chatSettle: async (_t: string, _c: string, kind: string) => { settles.push(kind); return { status: 'superseded' }; } } as unknown as LexyStore,
      dailyTurns: 300, propose: async () => ({ kind: 'reply', text: 'Yes.' }) as never, showTyping: (s) => typed.push(s), clock: () => new Date(AT),
    });
    expect(settles).toEqual(['reply']);
    expect(r.outcomes).toEqual({ superseded: 1 });
    expect(typed).toEqual(['e'.repeat(64)]);
  });
  it('after the screening call the model is told so, and only then', () => {
    expect(callStatusFor('warm', 'call_done')).toBe(texts.NATURAL_CALL_DONE_STATUS);
    expect(callStatusFor('warm', 'call_ended')).toBe('No call is planned. Never say or hint that you will call.');
  });
  it('N27: with no planned call neither a call nor a time is offered, whatever the two reads would say', async () => {
    const run = async (over: Partial<ClaimedChat>) => {
      const asked: string[] = [];
      const seen: ChatInput[] = [];
      await runChatTick({
        store: {
          chatClaim: async () => ({ status: 'ok', items: [chatItem(over)] }), chatSettle: async () => ({ status: 'ok' }), chatSettleTap: async () => ({ status: 'ok' }),
          chatSettleBook: async () => ({ status: 'ok' }), tapOfferable: async () => { asked.push('tap'); return true; },
          bookStatus: async () => { asked.push('book'); return { offerable: true, booked: false }; },
        } as unknown as WhatsappStore,
        dailyTurns: 300, tapEnabled: true, bookEnabled: true, propose: async (i: ChatInput) => { seen.push(i); return { kind: 'reply', text: 'Ten to seven.' } as never; }, clock: () => new Date(AT),
      });
      return { asked, tap: seen[0]?.tap, book: seen[0]?.book, asks: seen.length };
    };
    const ended = await run({ call: 'ended' } as Partial<ClaimedChat>);
    expect(ended).toEqual({ asked: [], tap: undefined, book: undefined, asks: 1 });
    expect(await run({})).toEqual({ asked: ['tap', 'book'], tap: true, book: true, asks: 1 });
    // without `natural` both reads are made, as today
    expect((await run({ call: 'ended', natural: false } as Partial<ClaimedChat>)).asked).toEqual(['tap', 'book']);
  });
  it('N25, N26: while an open question holds the call, neither bot text nor the model may promise one', () => {
    for (const lane of ['warm', 'cold'] as const) {
      for (const tap of [true, false]) expect(callStatusFor(lane, 'call_held', tap)).toBe(texts.NATURAL_CALL_HELD_STATUS);
      expect(mayPromiseCall(lane, 'call_held')).toBe(false);
      expect(allowedFor(lane, 'call_held', 2)).toEqual(['stop']);
    }
  });
});

describe('N43: the short answers of everyday chat', () => {
  const ANS: Record<string, string[]> = {
    yes: ['hanji', 'haanji', 'ha', 'jee haan', 'bilkul', 'zaroor', 'haan kar dijiye', 'ys', 'yes that works', 'yes confirm', 'confirm', 'confirmed', 'Hanji sir', 'Confirmed.'],
    ok: ['done', 'fine', 'k', 'chalega', 'alright', 'cool', 'thik h', 'Done sir'],
    no: ['na', 'noo', 'mat karo'],
    not_int: ['ok not interested'],
    want: ['please call', 'pls call', 'you can call', 'yes please call', 'call please'],
  };
  for (const [ans, all] of Object.entries(ANS)) {
    it(`${ans}: ${all.join(', ')}`, () => {
      // never `plain`: none of them can close an application on "Are you not interested?"
      for (const t of all) expect(readNatural(t), t).toEqual({ ans });
    });
  }
  it('N64: a thumbs up next to a sound of thinking counts as the thumbs up', () => {
    for (const t of ['hmm \u{1F44D}', '\u{1F44D} hmm', 'umm \u{1F44D}\u{1F3FD}']) expect(readNatural(t), t).toEqual({ ans: 'thumb' });
  });

  it('N59: a sound of thinking or dots alone is a filler, never an answer; anything with a meaning is not one', () => {
    for (const t of ['hmm', 'Hmm', 'hmmmm', 'hm', 'umm', 'um', 'uhh', 'er', 'erm', 'mmm', 'hmm hmm', 'hmm...', 'hmm sir', '...', '..', '.', '\u2026', ' . . . ', '\u0939\u092e\u094d\u092e']) {
      expect(readNatural(t), t).toEqual({ filler: true });
    }
    for (const t of ['hmm?', '?', 'hmm ok', 'hmm yes', 'hmm no', 'hmm tomorrow', 'hmm what is the salary', 'mhm', 'uh huh', 'me', 'hum', 'm', 'ok', 'yes', 'no', 'stop', 'hmm stop', 'accha', '']) {
      expect(readNatural(t).filler, t).toBeUndefined();
    }
  });

  it('N56: a yes that speaks of a call is marked, so it is never a yes to "stop all calls?"', () => {
    for (const t of ['yes you can', 'yes call', 'haan call', 'sure call', 'haan phone karo', 'yes call karo', 'Yes you can sir']) {
      expect(readNatural(t), t).toEqual({ ans: 'yes', call: true });
    }
    for (const t of ['haan', 'ji haan', 'yes please', 'sure', 'haan kar do', 'bilkul']) expect(readNatural(t).call, t).toBeUndefined();
    const item = parseWebhook(body({ id: wam(8), type: 'text', text: { body: 'yes call' } }), PHONE_ID, null, true).messages[0];
    expect(item).toMatchObject({ nat: { ans: 'yes', call: true } });
  });
  it('only as the whole message; "y" and "accha" go to the chat', () => {
    for (const t of ['y', 'accha', 'confirm the salary', 'is it done?', 'fine but after 6', 'bilkul nahi', 'you can call me an idiot', 'na bhai kal', 'cool what is the pay', 'yes you can ask', 'call', 'done?', 'confirm?']) {
      expect(readNatural(t).ans, t).toBeUndefined();
    }
  });
  it('"please call" is the wish "call me": the item says so; the switch off keeps the item of today', () => {
    const raw = body({ id: wam(9), type: 'text', text: { body: 'please call' } });
    const on = parseWebhook(raw, PHONE_ID, null, true).messages[0];
    const off = parseWebhook(raw, PHONE_ID).messages[0];
    expect(JSON.stringify(on)).toContain('"call_ask":true');
    expect(JSON.stringify(off)).not.toContain('call_ask');
    expect(JSON.stringify(off)).not.toContain('"nat"');
  });
});

describe('N44: an action she was not offered, and a time that is still open', () => {
  const answer = (action: string, reply: string, topic = '') => ({ runner: { runDeepseek: async () => JSON.stringify({ action, reply, topic }) } });
  const input = (text: string, natural?: { timeOpen: boolean }, over: Partial<ChatInput> = {}): ChatInput => ({
    job: { title: 'Inside Sales', description: 'Full-time role in Pune.' }, lane: 'warm', state: 'waiting', allowed: ['stop'], hours: { open: '09:00', close: '21:00' },
    chat: [{ from: 'christy', text: 'Shall I call you on Wed 4 Nov at 5 PM?' }, { from: 'candidate', text }], ...(natural ? { natural } : {}), ...over,
  });
  it('her words never go alone; without `natural` the answer is the one of today', async () => {
    expect(await proposeChatReply(input('haan bilkul', { timeOpen: true }), answer('yes', 'Great.'))).toEqual({ kind: 'again' });
    expect(await proposeChatReply(input('haan bilkul', { timeOpen: false }), answer('yes', 'Great.'))).toEqual({ kind: 'again' });
    expect(await proposeChatReply(input('haan bilkul'), answer('yes', 'Great.'))).toEqual({ kind: 'reply', text: 'Great.' });
    for (const action of ['no', 'tomorrow']) {
      expect(await proposeChatReply(input('theek h dekhte hain', { timeOpen: true }), answer(action, 'Sure, noted.')), action).toEqual({ kind: 'again' });
      const other = await proposeChatReply(input('theek h dekhte hain', { timeOpen: false }), answer(action, 'Sure, noted.'));
      expect(JSON.stringify(other), action).not.toContain('Sure, noted.');
    }
    expect(await proposeChatReply(input('theek h dekhte hain', { timeOpen: false }, { state: 'call_held' }), answer('no', 'Okay.'))).toEqual({ kind: 'again' });
  });
  const tick = async (text: string, proposal: unknown, over: Record<string, unknown> = {}, again: unknown = { status: 'ok', sent: 'bkask_202611041700' }) => {
    const calls: string[] = [];
    const settle = (name: string) => async (_t: string, _c: string, kind: string) => { calls.push(`${name}:${kind}`); return { status: 'ok', sent: name }; };
    const item = {
      thread_id: THREAD, claimed_at: AT, lane: 'warm', state: 'waiting', job_title: 'Inside Sales', job_description: 'x', deferrals_left: 2, natural: true, time_open: true, mid_sha: null,
      chat: [{ from: 'christy', kind: 'reply', code: 'bkask_202611041700', voice: 'en' }, { from: 'candidate', kind: 'text', text }], ...over,
    } as unknown as ClaimedChat;
    const r = await runChatTick({
      store: {
        chatClaim: async () => ({ status: 'ok', items: [item] }), chatSettle: settle('chat'), chatSettleTap: settle('tap'), chatSettleBook: settle('book'),
        chatSettleAgain: async (_t: string, _c: string, xpp: boolean, _n: string, team?: boolean) => { calls.push(`again:${xpp}${team === true ? ':team' : ''}`); return again; },
      } as unknown as WhatsappStore,
      dailyTurns: 300, tapEnabled: true, bookEnabled: true, propose: async () => proposal as never, clock: () => new Date(AT),
    });
    return { calls, outcomes: r.outcomes };
  };
  it('a message that asked nothing: the open time is asked again, whatever she wrote', async () => {
    for (const p of [{ kind: 'reply', text: 'Great.' }, { kind: 'handoff' }, { kind: 'confirm', action: 'yes' }, { kind: 'fallback', code: 'x' }, { kind: 'again' }]) {
      // N54: a turn that would have been handed over is still flagged for the team
      const team = p.kind === 'handoff' || p.kind === 'fallback' ? ':team' : '';
      expect(await tick('haan bilkul', p), JSON.stringify(p)).toEqual({ calls: [`again:false${team}`], outcomes: { again_bkask_202611041700: 1 } });
    }
  });
  it('a real question gets its answer, "stop" and "no" their question, another time the booking', async () => {
    expect((await tick('what is the salary?', { kind: 'reply', text: 'I do not have that detail.' })).calls).toEqual(['chat:reply']);
    expect((await tick('stop this', { kind: 'confirm', action: 'stop' })).calls.join()).toMatch(/confirm$/);
    expect((await tick('i do not want it', { kind: 'confirm', action: 'no' })).calls.join()).toMatch(/confirm$/);
    expect((await tick('haan bilkul', { kind: 'reply', text: 'Great.' }, { time_open: false })).calls).toEqual(['chat:reply']);
    expect((await tick('haan bilkul', { kind: 'reply', text: 'Great.' }, { natural: false })).calls).toEqual(['chat:reply']);
  });
  it('superseded ends the turn; a refused or missing call ends it with the fixed line, never with her words', async () => {
    expect(await tick('haan bilkul', { kind: 'again' }, {}, { status: 'superseded' })).toEqual({ calls: ['again:false'], outcomes: { superseded: 1 } });
    expect((await tick('haan bilkul', { kind: 'again' }, {}, { status: 'not_deployed' })).calls).toEqual(['again:false', 'chat:handoff']);
  });
  it('Lexy: "no" where it was not offered sends the fixed line, not her words; without `natural` as today', async () => {
    const lx = (natural?: true) => proposeLexyReply({
      job: { title: 'Inside Sales', description: 'x' }, inviteStatus: 'interviewed', approvedAnswers: [],
      chat: [{ from: 'lexy', text: 'Thank you.' }, { from: 'candidate', text: 'i will not come' }], ...(natural ? { natural } : {}),
    }, answer('no', 'Okay, noted.'));
    expect(JSON.stringify(await lx(true))).not.toContain('noted');
    expect(JSON.stringify(await lx())).toContain('noted');
  });
});

describe('N13: the webhook and Try it', () => {
  const post = async (natural: boolean) => {
    const items: unknown[] = [];
    const woken: string[] = [];
    const ticks = createTickMemory();
    const app = express();
    app.use('/wa', createWhatsappWebhookRouter({
      config: () => cfg(natural ? { WHATSAPP_NATURAL_ENABLED: 'true' } : {}), clock: () => new Date(AT), ticks,
      store: () => ({ recordInbound: async (rows: unknown) => { items.push(rows); return { status: 'ok', received: 1, matched: 1, actions: { chat: 1 }, chat_pending: 1 }; } }) as unknown as WhatsappStore,
      wakeChat: () => { woken.push('chat'); }, wakeChatLater: () => { woken.push('later'); }, wakeSender: () => undefined,
    }));
    const raw = JSON.stringify(body({ id: wam(1), type: 'text', text: { body: 'what are the hours?' } }));
    const r = await request(app).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
    expect(r.status).toBe(200);
    return { stored: JSON.stringify(items), woken, kept: ticks.size() };
  };
  it('off: nothing new goes to the database, is kept or woken; on: the object, the id in memory, the later wake', async () => {
    const off = await post(false);
    expect(off.stored).not.toContain('"nat"');
    expect([off.woken, off.kept]).toEqual([['chat'], 0]);
    const on = await post(true);
    expect(on.stored).toContain('"nat"');
    expect(on.stored).not.toContain('wamid.');
    expect([on.woken, on.kept]).toEqual([['chat', 'later'], 1]);
  });
  it('Try it shows the fallback words candidates get', async () => {
    const answer = { status: 'ok', enabled: true, pay_allowed: false, website: null, items: [], job: { title: 'Inside Sales', description: 'x' } };
    const run = async (natural: boolean, bot: 'christy' | 'lexy') => {
      const out = await runKnowledgeTry(
        { bot, job_mapping_id: null, use: 'draft', ...(bot === 'lexy' ? { lexy_status: 'not_booked' } : { christy_situation: 'warm_before_call' }), chat: [{ from: 'candidate', text: 'Where is the office?' }] } as never,
        { store: { tryItems: async () => answer } as never, runner: { runDeepseek: async () => 'not json' } as never, log: () => undefined, natural },
      );
      if ('error' in out) throw new Error(out.error);
      return out.messages[0]!.text;
    };
    for (const bot of ['christy', 'lexy'] as const) {
      expect(await run(true, bot)).toBe(texts.NATURAL_FALLBACK);
      expect(await run(false, bot)).not.toBe(texts.NATURAL_FALLBACK);
    }
  });
});

describe('N13: the running service', () => {
  /** A store that only counts calls; every read answers "nothing". */
  const counting = (calls: string[]) => {
    const target: Record<string, unknown> = {};
    for (const k of ['plan', 'claim', 'heartbeat', 'reconcile', 'chatClaim', 'chatSettle', 'naturalClaim', 'naturalSettle', 'firstToday']) {
      target[k] = async () => { calls.push(k); return { status: 'ok', items: [], count: 0 }; };
    }
    return target;
  };
  it.each([[undefined, 'chatClaim'], ['false', 'chatClaim'], ['true', 'naturalClaim']] as const)('WHATSAPP_NATURAL_ENABLED=%s: both chat loops claim with %s', async (value, claim) => {
    const christy: string[] = [];
    const lexy: string[] = [];
    const rt = createWhatsappRuntime({
      env: {
        WHATSAPP_ENABLED: 'true', WHATSAPP_CHAT_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-invented-unit', WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
        WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: 'verify-token-invented-unit', ...(value === undefined ? {} : { WHATSAPP_NATURAL_ENABLED: value }),
      } as NodeJS.ProcessEnv,
      store: counting(christy) as unknown as WhatsappStore, lexyStore: counting(lexy) as unknown as LexyStore, lexyPreflight: null,
      lexyBooking: () => ({ publicOn: false, bookUrl: null, requireR1Stage: false }), client: { sendTemplate: vi.fn(), sendReply: vi.fn() },
    })!;
    await rt.tickAll();
    await rt.stop();
    const claims = (c: string[]) => c.filter((k) => k === 'chatClaim' || k === 'naturalClaim');
    expect([claims(christy), claims(lexy)]).toEqual([[claim], [claim]]);
  });

  describe('N33: the unanswered "not interested?" is settled by the reconcile tick', () => {
    const run = async (env: Record<string, string>, over: Partial<Record<string, () => Promise<unknown>>>) => {
      const calls: string[] = [];
      const lines: string[] = [];
      const spy = vi.spyOn(console, 'warn').mockImplementation((l: unknown) => { lines.push(String(l)); });
      const s = { ...counting(calls), naturalExpire: async () => { calls.push('naturalExpire'); return { status: 'ok', settled: 0 }; }, ...over };
      const rt = createWhatsappRuntime({
        env: { WHATSAPP_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-invented-unit', WHATSAPP_PHONE_NUMBER_ID: PHONE_ID, WHATSAPP_APP_SECRET: SECRET,
          WHATSAPP_VERIFY_TOKEN: 'verify-token-invented-unit', ...env } as unknown as NodeJS.ProcessEnv,
        store: s as unknown as WhatsappStore, lexyStore: counting([]) as unknown as LexyStore, lexyPreflight: null,
        lexyBooking: () => ({ publicOn: false, bookUrl: null, requireR1Stage: false }), client: { sendTemplate: vi.fn(), sendReply: vi.fn() },
      })!;
      await rt.tickAll();
      await rt.stop();
      spy.mockRestore();
      return { calls, logged: lines.filter((l) => l.includes('whatsapp_natural')).map((l) => (JSON.parse(l) as Record<string, unknown>)) };
    };
    it.each([{}, { WHATSAPP_NATURAL_ENABLED: 'false' }, { WHATSAPP_NATURAL_ENABLED: 'true', WHATSAPP_CHAT_ENABLED: 'true' }])(
      'whatever the server setting says: %j', async (env) => {
        const r = await run(env as Record<string, string>, {});
        expect(r.calls.filter((c) => c === 'naturalExpire' || c === 'reconcile')).toEqual(['naturalExpire', 'reconcile']);
      });
    it('before 0260 is applied nothing is logged; an error is a code, and neither stops the reconcile', async () => {
      for (const [answer, logged] of [
        [async () => ({ status: 'not_deployed', settled: 0 }), []],
        [async () => ({ status: 'db_error', settled: 0 }), [['whatsapp_natural_expire_error', 'db_error']]],
        [async () => { throw new Error('x'); }, [['whatsapp_natural_expire_throw', undefined]]],
      ] as const) {
        const r = await run({}, { naturalExpire: answer });
        expect(r.logged.map((l) => [l.error_category, l.error_type])).toEqual(logged);
        expect(r.calls).toContain('reconcile');
      }
      const broken = await run({}, { reconcile: async () => { throw new Error('x'); } });
      expect(broken.calls).toContain('naturalExpire');
    });
    it('the store reads the plain number the function answers', async () => {
      const answers: unknown[] = [{ data: 3, error: null }, { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }, { data: null, error: { code: '57014', message: 'x' } }, { data: 'no', error: null }];
      const rpc = vi.fn(async () => answers.shift());
      const s = createSupabaseWhatsappStore({ rpc } as never);
      const got = [];
      for (let i = 0; i < 4; i += 1) got.push(await s.naturalExpire!(AT));
      expect(got).toEqual([{ status: 'ok', settled: 3 }, { status: 'not_deployed', settled: 0 }, { status: 'db_error', settled: 0 }, { status: 'bad_answer', settled: 0 }]);
      expect(rpc).toHaveBeenCalledWith('whatsapp_natural_expire', { p_now: AT });
    });
  });
});
