/**
 * M050 WhatsApp before Christy's calls: the API side (config, words by code, the Meta client, the
 * webhook, the sender, the chat worker, the panel, the Ashby facts, the operator CLI). The database
 * rules are proven on real rows by app/supabase/tests/whatsapp_assert.sql; the whole path over a
 * real database and a fake Meta server by whatsapp-e2e.test.ts. All data here is invented.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runWhatsappAdmin } from '../../scripts/whatsapp-admin.js';
import { parsePhoneFacts, type PartnerAssessmentView } from '../integrations/ashby-partner/store.js';
import { computeAshbyView } from '../integrations/ashby-partner/view.js';
import { PHONE_VIEW_WORDS, PHONE_WHATSAPP_SENTENCES } from '../integrations/ashby-partner/view-phone.js';
import { allowedFor, historyForModel, runChatTick } from '../integrations/whatsapp/chat-worker.js';
import { buildReplyBody, buildTemplateBody, classifyMetaError, classifyThrown, createWhatsappClient, type FetchLike } from '../integrations/whatsapp/client.js';
import {
  loadWhatsappConfig,
  whatsappCanSend,
  whatsappFirstMessagesActive,
  whatsappHandshakeActive,
  whatsappPlanScope,
  whatsappRuntimeWanted,
  whatsappWebhookActive,
  whatsappWebhookMissingNumberId,
} from '../integrations/whatsapp/config.js';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import { buttonPayload, parseButtonPayload, renderReply, whatsappPanelThreads } from '../integrations/whatsapp/render.js';
import { createWhatsappRuntime } from '../integrations/whatsapp/runtime.js';
import { firstNameOf, runSenderTick } from '../integrations/whatsapp/sender.js';
import { createSupabaseWhatsappStore, isMissingFunction, type ClaimedChat, type ClaimedMessage, type Json, type WhatsappStore } from '../integrations/whatsapp/store.js';
import { REPLY_FALLBACK, REPLY_STOP, REPLY_YES_IN_HOURS, WARM_TEMPLATE_BODY } from '../integrations/whatsapp/texts.js';
import { PHONE_PROGRESS_REASON_ALLOWLIST } from '../lib/candidate-phone-progress.js';
import { createWhatsappWebhookRouter } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, metaStatusBody, signMetaWebhook, startFakeMetaServer, type FakeMetaServer } from './support/fake-meta-whatsapp.js';

const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');
const MIGRATION = readFileSync(new URL('../../../supabase/migrations/0216_whatsapp.sql', import.meta.url), 'utf8');

const PHONE = '+919999200001';
const DIGITS = '919999200001';
const NAME = 'Asha Invented';
const THREAD = '7a000000-0000-4000-8000-0000000000a1';
const MSG = '7a000000-0000-4000-8000-0000000000b1';
const SECRET = 'app-secret-invented-one';
const VERIFY = 'verify-token-invented-one';
const PHONE_ID = '1234567890';

const LIVE_ENV = {
  WHATSAPP_ENABLED: 'true',
  WHATSAPP_ACCESS_TOKEN: 'token-invented-one',
  WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
  WHATSAPP_APP_SECRET: SECRET,
  WHATSAPP_VERIFY_TOKEN: VERIFY,
  PHONE_DUE_READ_MODE: 'dialable',
  PHONE_SCREENING_ENABLED: 'true',
  PHONE_RUNTIME_ENABLED: 'true',
  PHONE_DIAL_MODE: 'live',
  PHONE_DIAL_SCOPE: 'pipeline',
} as NodeJS.ProcessEnv;

/** A store that records every call and answers what the test says. */
function fakeStore(over: Partial<WhatsappStore> = {}): WhatsappStore & { calls: [string, unknown[]][] } {
  const calls: [string, unknown[]][] = [];
  const rec = <T>(name: string, answer: T) => async (...args: unknown[]) => {
    calls.push([name, args]);
    return answer;
  };
  const base: WhatsappStore = {
    heartbeat: rec('heartbeat', { status: 'ok' } as Json),
    plan: rec('plan', { status: 'ok' } as Json),
    claim: rec('claim', { status: 'ok', items: [] as ClaimedMessage[] }),
    settle: rec('settle', { status: 'ok' } as Json),
    applyStatuses: rec('applyStatuses', { status: 'ok' } as Json),
    recordInbound: rec('recordInbound', { status: 'ok' } as Json),
    chatClaim: rec('chatClaim', { status: 'ok', items: [] as ClaimedChat[] }),
    chatSettle: rec('chatSettle', { status: 'ok', sent: 'chat' } as Json),
    reconcile: rec('reconcile', { status: 'ok' } as Json),
    overview: rec('overview', { status: 'ok', version: 3 } as Json),
    setSwitch: rec('setSwitch', { status: 'ok', version: 4 } as Json),
    candidateView: rec('candidateView', { first_name: 'Asha', threads: [] } as Json),
  };
  const merged = { ...base } as WhatsappStore & { calls: [string, unknown[]][] };
  for (const [k, v] of Object.entries(over)) {
    (merged as unknown as Record<string, unknown>)[k] = async (...args: unknown[]) => {
      calls.push([k, args]);
      return (v as (...a: unknown[]) => unknown)(...args);
    };
  }
  merged.calls = calls;
  return merged;
}

describe('config: dark by default', () => {
  it('nothing is on, nothing is built, with the shipped defaults and the placeholders', () => {
    for (const env of [{}, { WHATSAPP_ACCESS_TOKEN: 'replace_me', WHATSAPP_APP_SECRET: 'replace_me', WHATSAPP_VERIFY_TOKEN: 'replace_me', WHATSAPP_ENABLED: 'false' }]) {
      const c = loadWhatsappConfig(env as NodeJS.ProcessEnv);
      expect(c.enabled || c.chatEnabled || whatsappCanSend(c) || whatsappWebhookActive(c) || whatsappRuntimeWanted(c)).toBe(false);
      expect(createWhatsappRuntime({ env: env as NodeJS.ProcessEnv, store: fakeStore() })).toBeNull();
    }
  });

  it('first messages need the switch, a sender and the dialable due read', () => {
    expect(whatsappFirstMessagesActive(loadWhatsappConfig(LIVE_ENV), LIVE_ENV)).toBe(true);
    expect(whatsappFirstMessagesActive(loadWhatsappConfig(LIVE_ENV), { ...LIVE_ENV, PHONE_DUE_READ_MODE: 'legacy' })).toBe(false);
    expect(whatsappFirstMessagesActive(loadWhatsappConfig({ ...LIVE_ENV, WHATSAPP_ENABLED: 'yes' }), LIVE_ENV)).toBe(false);
    expect(whatsappFirstMessagesActive(loadWhatsappConfig({ ...LIVE_ENV, WHATSAPP_PHONE_NUMBER_ID: '' }), LIVE_ENV)).toBe(false);
  });

  it('F12: first messages only when the dialler would really dial; F8/F12: the plan scope is read per tick', () => {
    const c = loadWhatsappConfig(LIVE_ENV);
    for (const off of [{ PHONE_DIAL_MODE: 'synthetic' }, { PHONE_DIAL_MODE: 'off' }, { PHONE_RUNTIME_ENABLED: 'false' },
      { PHONE_SCREENING_ENABLED: '' }, { PHONE_DIAL_SCOPE: 'allowlist', PHONE_DIAL_ALLOWLIST: '' }]) {
      expect(whatsappFirstMessagesActive(c, { ...LIVE_ENV, ...off } as NodeJS.ProcessEnv)).toBe(false);
    }
    const digest = sha(PHONE);
    const allow = { ...LIVE_ENV, PHONE_DIAL_SCOPE: 'allowlist', PHONE_DIAL_ALLOWLIST: digest } as NodeJS.ProcessEnv;
    expect(whatsappFirstMessagesActive(c, allow)).toBe(true);
    expect(whatsappPlanScope(allow)).toEqual({ excludePhoneParsing: true, dialAllowlist: [digest] });
    expect(whatsappPlanScope({ ...LIVE_ENV, ASHBY_PHONE_PARSING_ENABLED: 'true' } as NodeJS.ProcessEnv))
      .toEqual({ excludePhoneParsing: false, dialAllowlist: null });
  });

  it('the base URL is https, or http on localhost only; numbers are bounded', () => {
    expect(loadWhatsappConfig({ WHATSAPP_BASE_URL: 'http://evil.example.com' }).baseUrl).toBe('https://graph.facebook.com');
    expect(loadWhatsappConfig({ WHATSAPP_BASE_URL: 'http://127.0.0.1:9999/x' }).baseUrl).toBe('http://127.0.0.1:9999');
    expect(loadWhatsappConfig({ WHATSAPP_DAILY_CAP: '-5' }).dailyCap).toBe(200);
    expect(loadWhatsappConfig({ WHATSAPP_DAILY_CAP: '99999999' }).dailyCap).toBe(200);
    expect(loadWhatsappConfig({ WHATSAPP_WARM_IN_FLIGHT: '0' }).warmInFlight).toBe(1);
  });
});

describe('words by code (W14, W21)', () => {
  it('every reply code the migration can queue renders; an unknown one renders nothing', () => {
    const codes = new Set<string>();
    for (const m of MIGRATION.matchAll(/whatsapp_queue_reply\(\s*[\w.]+,\s*(?:case[\s\S]*?end|'([a-z_]+)')/g)) {
      if (m[1]) codes.add(m[1]);
    }
    for (const m of MIGRATION.matchAll(/then '([a-z_]+)' else '([a-z_]+)' end, p_now\)/g)) codes.add(m[1]!).add(m[2]!);
    for (const m of MIGRATION.matchAll(/then '(yes_[a-z_]+)'/g)) codes.add(m[1]!);
    for (const a of ['yes', 'no', 'stop', 'tomorrow']) codes.add(`confirm_${a}`);
    codes.add('yes_soon');
    codes.delete('chat');
    codes.delete('confirm_');
    expect(codes.size).toBeGreaterThanOrEqual(15);
    for (const code of codes) expect(renderReply(code, null), code).not.toBeNull();
    expect(renderReply('chat', null, 'Hello there')).toEqual({ kind: 'text', body: 'Hello there' });
    expect(renderReply('chat', null, '')).toBeNull();
    expect(renderReply('surprise', null)).toBeNull();
  });

  it('the fallback carries the contact; on an open cold question the buttons come again (W10, W16)', () => {
    expect(renderReply('fallback', 'hiring@example.com')!.body).toBe(`${REPLY_FALLBACK} For anything else, write to hiring@example.com.`);
    const b = renderReply('fallback_buttons', null)!;
    expect(b.kind).toBe('buttons');
    expect(b.kind === 'buttons' && b.buttons.map((x) => x.choice)).toEqual(['yes', 'no']);
  });

  it('button payloads name a choice and a thread, nothing else', () => {
    expect(parseButtonPayload(buttonPayload('keep', THREAD))).toEqual({ choice: 'keep', threadId: THREAD });
    for (const bad of ['wa1:maybe:' + THREAD, 'wa1:yes:not-a-uuid', 'yes', 42, null, `wa2:yes:${THREAD}`]) {
      expect(parseButtonPayload(bad)).toBeNull();
    }
  });

  it('first names: the first word only; the model never gets one', () => {
    expect(firstNameOf('  Asha   Invented ')).toBe('Asha');
    expect(firstNameOf(null)).toBe('');
    const history = historyForModel({
      thread_id: THREAD, lane: 'warm', state: 'notice_sent', claimed_at: 'x', job_title: 'Sales Lead', job_description: '',
      deferrals_left: 2, chat: [{ from: 'christy', kind: 'template', code: 'warm' }, { from: 'candidate', kind: 'text', text: 'Which role?' }],
    });
    expect(history[0]!.text).not.toContain('Asha');
    expect(history[0]!.text).toContain('Sales Lead');
    expect(history.at(-1)).toEqual({ from: 'candidate', text: 'Which role?' });
  });
});

describe('the Meta client', () => {
  let meta: FakeMetaServer;
  beforeAll(async () => {
    meta = await startFakeMetaServer();
  });
  afterAll(async () => {
    await meta.close();
  });
  const config = () => loadWhatsappConfig({ ...LIVE_ENV, WHATSAPP_BASE_URL: meta.baseUrl });

  it('sends the template with the first name, the title and our payloads; replies as text or buttons', async () => {
    const client = createWhatsappClient(config());
    const r = await client.sendTemplate(PHONE, 'warm', THREAD, 'Asha', 'Sales Lead');
    expect(r).toEqual({ ok: true, messageId: 'wamid.fake.1' });
    const req = meta.requests.at(-1)!;
    expect(req.path).toBe(`/v21.0/${PHONE_ID}/messages`);
    expect(req.authorization).toBe('Bearer token-invented-one');
    expect(req.body.to).toBe(DIGITS);
    const tpl = req.body.template as { name: string; components: { type: string; parameters: { text?: string; payload?: string }[] }[] };
    expect(tpl.name).toBe('christy_warm_before_call_v1');
    expect(tpl.components[0]!.parameters.map((p) => p.text)).toEqual(['Asha', 'Sales Lead']);
    expect(tpl.components.slice(1).map((c) => c.parameters[0]!.payload)).toEqual([`wa1:tomorrow:${THREAD}`, `wa1:stop:${THREAD}`]);
    await client.sendReply(PHONE, THREAD, renderReply('confirm_no', null)!);
    const inter = meta.requests.at(-1)!.body.interactive as { action: { buttons: { reply: { id: string } }[] } };
    expect(inter.action.buttons.map((b) => b.reply.id)).toEqual([`wa1:no:${THREAD}`, `wa1:keep:${THREAD}`]);
  });

  it('classifies failures: recipient, account, transient, other; a bad number never leaves', async () => {
    const client = createWhatsappClient(config());
    meta.failNext(400, 131026);
    expect(await client.sendTemplate(PHONE, 'cold', THREAD, '', '')).toEqual({ ok: false, kind: 'recipient', code: 'meta_131026' });
    meta.failNext(401, 190);
    expect(await client.sendReply(PHONE, THREAD, { kind: 'text', body: 'x' })).toEqual({ ok: false, kind: 'account', code: 'meta_190' });
    meta.failNext(503, null);
    expect(await client.sendReply(PHONE, THREAD, { kind: 'text', body: 'x' })).toEqual({ ok: false, kind: 'transient', code: 'http_503' });
    expect(classifyMetaError(400, 999999)).toEqual({ kind: 'other', code: 'meta_999999' });
    const before = meta.requests.length;
    expect(await client.sendReply('12', THREAD, { kind: 'text', body: 'x' })).toEqual({ ok: false, kind: 'recipient', code: 'bad_number' });
    expect(meta.requests.length).toBe(before);
    const none = createWhatsappClient(loadWhatsappConfig({}));
    expect(await none.sendReply(PHONE, THREAD, { kind: 'text', body: 'x' })).toEqual({ ok: false, kind: 'account', code: 'not_configured' });
  });

  it('F7: 131049 and 130472 are "try later", not "cannot get WhatsApp"', async () => {
    const client = createWhatsappClient(config());
    meta.failNext(400, 131049);
    expect(await client.sendTemplate(PHONE, 'cold', THREAD, '', '')).toEqual({ ok: false, kind: 'later', code: 'meta_131049' });
    expect(classifyMetaError(400, 130472)).toEqual({ kind: 'later', code: 'meta_130472' });
    expect(classifyMetaError(400, 131026)).toEqual({ kind: 'recipient', code: 'meta_131026' });
  });

  it('F11: when we cannot know whether Meta accepted it, the result is unknown; a clear busy is transient', async () => {
    const answer = (status: number, body: unknown): FetchLike => async () => ({ status, json: async () => body });
    const send = (fetch: FetchLike) =>
      createWhatsappClient(config(), { fetch, timeoutMs: 20 }).sendTemplate(PHONE, 'cold', THREAD, '', '');
    expect(await send(answer(200, {}))).toEqual({ ok: false, kind: 'unknown', code: 'no_message_id' });
    expect(await send(answer(200, null))).toEqual({ ok: false, kind: 'unknown', code: 'no_message_id' });
    expect(await send(answer(502, null))).toEqual({ ok: false, kind: 'unknown', code: 'http_502' });
    expect(await send(answer(500, { error: { code: 131000, message: 'x' } }))).toEqual({ ok: false, kind: 'transient', code: 'meta_131000' });
    expect(await send(answer(429, { error: { message: 'x' } }))).toEqual({ ok: false, kind: 'transient', code: 'http_429' });
    const hang: FetchLike = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    expect(await send(hang)).toEqual({ ok: false, kind: 'unknown', code: 'timeout' });
    const refused: FetchLike = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
    expect(await send(refused)).toEqual({ ok: false, kind: 'transient', code: 'not_connected' });
    const reset: FetchLike = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
    expect(await send(reset)).toEqual({ ok: false, kind: 'unknown', code: 'network' });
    expect(classifyThrown(new Error('x'), true)).toEqual({ kind: 'unknown', code: 'timeout' });
  });

  it('an empty name becomes "there" (W18)', () => {
    const body = buildTemplateBody(config(), DIGITS, 'cold', THREAD, '', 'Sales Lead') as { template: { components: { parameters: { text?: string }[] }[] } };
    expect(body.template.components[0]!.parameters[0]!.text).toBe('there');
    expect(buildReplyBody(DIGITS, THREAD, { kind: 'text', body: REPLY_STOP })).toMatchObject({ type: 'text', text: { body: REPLY_STOP } });
  });
});

describe('inbound parsing', () => {
  const msg = (m: Record<string, unknown>) => metaInboundBody(PHONE_ID, DIGITS, { id: 'wamid.in.1', timestamp: '1793600000', ...m });

  it('typed words are classified; the number and Meta ids are hashed, never passed on', () => {
    const p = parseWebhook(msg({ type: 'text', text: { body: 'STOP' }, context: { id: 'wamid.out.9' } }), PHONE_ID);
    expect(p.messages).toEqual([{
      mid_sha: sha('wamid.in.1'), from_sha: sha(PHONE), context_sha: sha('wamid.out.9'), kind: 'text',
      text: 'STOP', class: 'stop', at: new Date(1793600000 * 1000).toISOString(),
    }]);
    const flat = JSON.stringify(p);
    expect(flat).not.toContain(DIGITS);
    expect(flat).not.toContain('wamid');
    expect(flat).not.toContain('Invented Person');
  });

  it('buttons by our payload, media, reactions; another number id and junk are ignored', () => {
    const tpl = parseWebhook(msg({ type: 'button', button: { payload: `wa1:yes:${THREAD}`, text: 'Yes, call me' } }), PHONE_ID).messages[0]!;
    expect(tpl).toMatchObject({ kind: 'button', choice: 'yes', thread_hint: THREAD, label: 'Yes, call me' });
    const inter = parseWebhook(msg({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `wa1:later:${THREAD}`, title: 'Call me later' } } }), PHONE_ID).messages[0]!;
    expect(inter).toMatchObject({ kind: 'button', choice: 'later' });
    const foreign = parseWebhook(msg({ type: 'button', button: { payload: 'something else', text: 'Hi' } }), PHONE_ID).messages[0]!;
    expect(foreign.choice).toBeUndefined();
    expect(parseWebhook(msg({ type: 'audio', audio: { id: 'm' } }), PHONE_ID).messages[0]!.kind).toBe('media');
    expect(parseWebhook(msg({ type: 'reaction' }), PHONE_ID).messages[0]!.kind).toBe('reaction');
    expect(parseWebhook(msg({ type: 'text', text: { body: 'hi' } }), '999').foreign).toBe(1);
    // F14: with no number id of our own, nothing is ours.
    const unowned = parseWebhook(msg({ type: 'text', text: { body: 'STOP' } }), null);
    expect(unowned).toEqual({ messages: [], statuses: [], foreign: 1 });
    expect(parseWebhook({ object: 'page' }, PHONE_ID).messages).toEqual([]);
    expect(parseWebhook(metaInboundBody(PHONE_ID, 'abc', { id: 'x', timestamp: '1793600000', type: 'text', text: { body: 'x' } }), PHONE_ID).messages).toEqual([]);
  });

  it('statuses: hashed id; a recipient failure is marked so', () => {
    const p = parseWebhook(metaStatusBody(PHONE_ID, [
      { id: 'wamid.out.1', status: 'delivered', recipient_id: DIGITS },
      { id: 'wamid.out.2', status: 'failed', errors: [{ code: 131026 }] },
      { id: 'wamid.out.3', status: 'deleted' },
      { id: 'wamid.out.4', status: 'failed', errors: [{ code: 131049 }] },
    ]), PHONE_ID);
    expect(p.statuses).toEqual([
      { id_sha: sha('wamid.out.1'), status: 'delivered' },
      { id_sha: sha('wamid.out.2'), status: 'failed', code: 'meta_131026', kind: 'recipient' },
      { id_sha: sha('wamid.out.4'), status: 'failed', code: 'meta_131049', kind: 'later' },
    ]);
  });
});

/** POST whose headers announce 400 KiB but whose body stops after one byte. */
function postUnfinishedBody(target: express.Express): Promise<{ status: number | undefined; body: unknown }> {
  return new Promise((resolve, reject) => {
    const server = target.listen(0, '127.0.0.1', () => {
      const req = http.request({
        host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST',
        path: '/api/integrations/whatsapp/webhook', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': String(400 * 1024) },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => { text += c; });
        res.on('end', () => {
          req.destroy();
          server.close();
          server.closeAllConnections();
          resolve({ status: res.statusCode, body: JSON.parse(text) });
        });
      });
      req.on('error', (e) => { server.close(); reject(e); });   // after the answer: a no-op
      req.write('x');
    });
  });
}

describe('the webhook (W3)', () => {
  const app = (env: NodeJS.ProcessEnv, store: WhatsappStore) => {
    const a = express();
    a.use('/api/integrations/whatsapp', createWhatsappWebhookRouter({ config: () => loadWhatsappConfig(env), store: () => store, clock: () => new Date('2026-11-02T03:40:00Z') }));
    return a;
  };
  const signed = (body: unknown) => {
    const raw = JSON.stringify(body);
    return { raw, sig: signMetaWebhook(raw, SECRET) };
  };

  it('dark (F14: the app secret AND our number id): 200 disabled, the body never read, nothing stored', async () => {
    const darkEnvs = [{}, { ...LIVE_ENV, WHATSAPP_APP_SECRET: 'replace_me' }, { ...LIVE_ENV, WHATSAPP_PHONE_NUMBER_ID: '' },
      { WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY }];
    // A body that is announced and never finished: a handler that waited for it would never answer.
    const unread = fakeStore();
    expect(await postUnfinishedBody(app({}, unread))).toEqual({ status: 200, body: { status: 'disabled' } });
    expect(unread.calls).toEqual([]);
    for (const env of darkEnvs) {
      const store = fakeStore();
      const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
      const r = await request(app(env as NodeJS.ProcessEnv, store)).post('/api/integrations/whatsapp/webhook').set('content-type', 'application/json').send(body);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ status: 'disabled' });
      expect(store.calls).toEqual([]);
    }
    expect(whatsappWebhookMissingNumberId(loadWhatsappConfig({ WHATSAPP_APP_SECRET: SECRET } as NodeJS.ProcessEnv))).toBe(true);
    expect(whatsappWebhookMissingNumberId(loadWhatsappConfig(LIVE_ENV))).toBe(false);
  });

  it('F14: the handshake needs only the verify token; without it 404', async () => {
    for (const env of [{}, { ...LIVE_ENV, WHATSAPP_VERIFY_TOKEN: '' }]) {
      const g = await request(app(env as NodeJS.ProcessEnv, fakeStore())).get('/api/integrations/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1');
      expect(g.status).toBe(404);
    }
    const only = { WHATSAPP_VERIFY_TOKEN: VERIFY } as NodeJS.ProcessEnv;
    expect(whatsappHandshakeActive(loadWhatsappConfig(only))).toBe(true);
    const ok = await request(app(only, fakeStore())).get(`/api/integrations/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=5512`);
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('5512');
  });

  it('works while sending is off: the handshake and the replies', async () => {
    const env = { WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY, WHATSAPP_PHONE_NUMBER_ID: PHONE_ID } as NodeJS.ProcessEnv;
    const store = fakeStore();
    const ok = await request(app(env, store)).get(`/api/integrations/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=8172634`);
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('8172634');
    const no = await request(app(env, store)).get('/api/integrations/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong-token-0001&hub.challenge=1');
    expect(no.status).toBe(403);
    const { raw, sig } = signed(metaInboundBody(PHONE_ID, DIGITS, { id: 'wamid.in.2', timestamp: '1793600000', type: 'text', text: { body: 'stop' } }));
    const r = await request(app(env, store)).post('/api/integrations/whatsapp/webhook').set('content-type', 'application/json').set('x-hub-signature-256', sig).send(raw);
    expect(r.status).toBe(200);
    const [name, args] = store.calls[0]!;
    expect(name).toBe('recordInbound');
    expect((args[0] as { class: string }[])[0]!.class).toBe('stop');
    expect(args[1]).toBe(false);
  });

  it('a bad signature is refused before parsing; a store failure is a 500 so Meta sends it again', async () => {
    const store = fakeStore();
    const { raw } = signed(metaInboundBody(PHONE_ID, DIGITS, { id: 'wamid.in.3', timestamp: '1793600000', type: 'text', text: { body: 'yes' } }));
    const bad = await request(app(LIVE_ENV, store)).post('/api/integrations/whatsapp/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, 'another-secret-one')).send(raw);
    expect(bad.status).toBe(401);
    expect(store.calls).toEqual([]);
    const failing = fakeStore({ recordInbound: async () => ({ status: 'db_error' }) });
    const r = await request(app(LIVE_ENV, failing)).post('/api/integrations/whatsapp/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain(DIGITS);
    const st = signed(metaStatusBody(PHONE_ID, [{ id: 'wamid.out.1', status: 'read' }]));
    const s2 = fakeStore();
    const rs = await request(app({ ...LIVE_ENV, WHATSAPP_CHAT_ENABLED: 'true' }, s2)).post('/api/integrations/whatsapp/webhook').set('content-type', 'application/json').set('x-hub-signature-256', st.sig).send(st.raw);
    expect(rs.status).toBe(200);
    expect(s2.calls.map((c) => c[0])).toEqual(['applyStatuses']);
  });
});

describe('the sender', () => {
  const claimed = (over: Partial<ClaimedMessage>): ClaimedMessage => ({
    message_id: MSG, thread_id: THREAD, purpose: 'warm_notice', lane: 'warm', reply_code: null, phone_e164: PHONE,
    name: NAME, job_title: 'Sales Lead', text: null, ...over,
  });

  it('plans, sends, stores only the digest of the Meta id, then beats', async () => {
    const store = fakeStore({ claim: async () => ({ status: 'ok', items: [claimed({}), claimed({ message_id: 'm2', purpose: 'reply', reply_code: 'yes_in_hours' })] }) });
    const sent: unknown[][] = [];
    const lines: string[] = [];
    const r = await runSenderTick({
      store,
      client: {
        sendTemplate: async (...a) => { sent.push(a); return { ok: true, messageId: 'wamid.x.1' }; },
        sendReply: async (...a) => { sent.push(a); return { ok: false, kind: 'transient', code: 'http_503' }; },
      },
      config: () => loadWhatsappConfig(LIVE_ENV),
      firstMessagesActive: () => true,
      clock: () => new Date('2026-11-02T03:40:00Z'),
      log: (e, f) => lines.push(JSON.stringify([e, f])),
    });
    expect(r).toEqual({ planned: true, claimed: 2, sent: 1, failed: 1, heartbeat: true, lexyPlanned: false });
    expect(sent[0]).toEqual([PHONE, 'warm', THREAD, 'Asha', 'Sales Lead']);
    expect(sent[1]).toEqual([PHONE, THREAD, { kind: 'text', body: REPLY_YES_IN_HOURS }]);
    const settles = store.calls.filter((c) => c[0] === 'settle').map((c) => c[1].slice(0, 5));
    expect(settles).toEqual([[MSG, 'sent', sha('wamid.x.1'), null, null], ['m2', 'failed', null, 'http_503', 'transient']]);
    expect(store.calls.map((c) => c[0])).toEqual(['plan', 'claim', 'settle', 'settle', 'heartbeat']);
    expect(store.calls[0]![1][4]).toEqual({ excludePhoneParsing: false, dialAllowlist: null });
    const flat = lines.join('\n') + JSON.stringify(store.calls.filter((c) => c[0] !== 'claim'));
    for (const secret of [PHONE, DIGITS, 'Asha', 'wamid.x.1', REPLY_YES_IN_HOURS]) expect(flat).not.toContain(secret);
  });

  it('F11: an unknown send is settled unknown (never sent again by itself); F8/F12: the scope reaches the plan', async () => {
    const store = fakeStore({ claim: async () => ({ status: 'ok', items: [claimed({ purpose: 'cold_question', lane: 'cold' })] }) });
    const scope = { excludePhoneParsing: true, dialAllowlist: [sha(PHONE)] };
    const r = await runSenderTick({
      store,
      client: { sendTemplate: async () => ({ ok: false, kind: 'unknown', code: 'timeout' }), sendReply: vi.fn() },
      config: () => loadWhatsappConfig(LIVE_ENV),
      firstMessagesActive: () => true,
      planScope: () => scope,
    });
    expect(r.failed).toBe(1);
    expect(store.calls.find((c) => c[0] === 'plan')![1][4]).toEqual(scope);
    expect(store.calls.find((c) => c[0] === 'settle')![1].slice(0, 5)).toEqual([MSG, 'unknown', null, 'timeout', null]);
  });

  it('first messages off: no plan, no heartbeat (the warm gate never waits on a sender that is not planning)', async () => {
    const store = fakeStore();
    await runSenderTick({ store, client: { sendTemplate: vi.fn(), sendReply: vi.fn() }, config: () => loadWhatsappConfig(LIVE_ENV), firstMessagesActive: () => false });
    expect(store.calls.map((c) => c[0])).toEqual(['claim']);
  });

  it('a failed plan or claim skips the heartbeat; an unknown reply code is failed, never sent', async () => {
    const store = fakeStore({
      plan: async () => ({ status: 'db_error' }),
      claim: async () => ({ status: 'ok', items: [claimed({ purpose: 'reply', reply_code: 'surprise' })] }),
    });
    const client = { sendTemplate: vi.fn(), sendReply: vi.fn() };
    const r = await runSenderTick({ store, client, config: () => loadWhatsappConfig(LIVE_ENV), firstMessagesActive: () => true });
    expect(r.heartbeat).toBe(false);
    expect(client.sendReply).not.toHaveBeenCalled();
    expect(store.calls.find((c) => c[0] === 'settle')![1].slice(0, 5)).toEqual([MSG, 'failed', null, 'unknown_code', 'other']);
  });
});

describe('the chat worker (W9, W19)', () => {
  const item = (over: Partial<ClaimedChat> = {}): ClaimedChat => ({
    thread_id: THREAD, lane: 'cold', state: 'asked', claimed_at: '2026-11-02T03:40:00.000Z', job_title: 'Sales Lead',
    job_description: 'Sell things.', deferrals_left: 2,
    chat: [{ from: 'christy', kind: 'template', code: 'cold' }, { from: 'candidate', kind: 'text', text: 'What is the pay?' }], ...over,
  });

  it('what the model may propose, per lane and state', () => {
    expect(allowedFor('cold', 'asked', 2)).toEqual(['stop', 'yes', 'no']);
    expect(allowedFor('cold', 'yes', 2)).toEqual(['stop', 'no', 'tomorrow']);
    expect(allowedFor('cold', 'yes', 0)).toEqual(['stop', 'no']);
    expect(allowedFor('cold', 'no', 2)).toEqual(['stop']);
    expect(allowedFor('warm', 'notice_sent', 1)).toEqual(['stop', 'no', 'tomorrow']);
    expect(allowedFor('warm', 'opted_out', 2)).toEqual(['stop']);
  });

  it('each outcome is settled by the database; a refused settle becomes the fallback', async () => {
    const cases: [Awaited<ReturnType<typeof import('../integrations/whatsapp/chat.js').proposeChatReply>>, unknown[]][] = [
      [{ kind: 'reply', text: 'The team will share pay details on the call.' }, ['reply', 'The team will share pay details on the call.', null]],
      [{ kind: 'confirm', action: 'yes' }, ['confirm', null, 'yes']],
      [{ kind: 'handoff', code: 'filter_time' }, ['handoff', null, null]],
      [{ kind: 'fallback', code: 'model_timeout' }, ['fallback', null, null]],
    ];
    for (const [proposal, expected] of cases) {
      const store = fakeStore({ chatClaim: async () => ({ status: 'ok', items: [item()] }) });
      const propose = vi.fn(async () => proposal);
      await runChatTick({ store, dailyTurns: 300, propose });
      const input = (propose.mock.calls[0] as unknown as [{ allowed: string[]; chat: { text: string }[] }])[0];
      expect(input.allowed).toEqual(['stop', 'yes', 'no']);
      expect(JSON.stringify(input)).not.toContain('Asha');
      expect(store.calls.find((c) => c[0] === 'chatSettle')![1].slice(2, 5)).toEqual(expected);
    }
    const refusing = fakeStore({
      chatClaim: async () => ({ status: 'ok', items: [item()] }),
      chatSettle: async (_t: string, _c: string, kind: string) => (kind === 'reply' ? { status: 'invalid_request' } : { status: 'ok', sent: 'fallback' }),
    });
    const r = await runChatTick({ store: refusing, dailyTurns: 300, propose: async () => ({ kind: 'reply', text: 'x'.repeat(5) }) });
    expect(r.outcomes).toEqual({ fallback: 1 });
  });
});

describe('the panel (W15)', () => {
  it('renders our codes from texts.ts, keeps the candidate words as text, drops junk', () => {
    const threads = whatsappPanelThreads({
      first_name: 'Asha',
      threads: [
        { id: THREAD, job_title: 'Sales Lead', lane: 'warm', state: 'notice_sent', needs_team: false, messages: [
          { id: 'a', at: '2026-11-02T03:40:00Z', from: 'christy', kind: 'template', code: 'warm', text: null, status: 'read' },
          { id: 'b', at: '2026-11-02T03:41:00Z', from: 'candidate', kind: 'text', code: null, text: 'stop', status: null },
          { id: 'c', at: '2026-11-02T03:42:00Z', from: 'christy', kind: 'text', code: 'stop', text: null, status: 'sent' },
          { id: 'd', at: 'x', from: 'robot' },
        ] },
        { id: 'bad', lane: 'other' },
      ],
    }, null);
    expect(threads).toHaveLength(1);
    expect(threads[0]!.messages.map((m) => m.text)).toEqual([
      WARM_TEMPLATE_BODY.replace('{{1}}', 'Asha').replace('{{2}}', 'Sales Lead'), 'stop', REPLY_STOP,
    ]);
  });
});

describe('Ashby: the WhatsApp facts (0217)', () => {
  const CAND = '6e000000-0000-4000-8000-0000000000c1';
  const ENG = '6e000000-0000-4000-8000-0000000000e1';
  const facts = (o: Record<string, unknown> = {}) => ({
    linked: true, late: false, candidate_id: CAND, block: null, engagement: { id: ENG, cycle: 1, state: 'eligible', reason: null },
    calls_made: 0, calls_max: 3, call_at: null, result: null, decision_blocked: false, ...o,
  });
  const wa = (state: string, lane = 'cold') => ({ lane, state, at: '2026-11-02T03:40:00+00:00', until: null, needs_team: false });
  const view = (raw: Record<string, unknown>): PartnerAssessmentView => ({
    assessment: {
      id: '6e000000-0000-4000-8000-0000000000a1', state: 'active', cancelCode: null, product: 'phone', channel: 'phone', origin: 'home_link',
      candidateId: CAND, inviteGeneration: 1, inviteExpiresAt: null, interviewRoundId: null, bookingId: null, ashbyViewCode: null,
      ashbyViewDigest: null, ashbySentAt: null, ashbyFailedAt: null, createdAt: 'x', updatedAt: 'x', inviteMailBy: 'ashby',
    },
    connection: { id: '6e000000-0000-4000-8000-000000000001', status: 'active', isHome: true, ashbyKeySource: 'home_env', ashbyKeyStatus: 'ok', updatesPaused: false, inviteMailBy: 'ashby' },
    mail: null, booking: null, round: null, verdict: null, decisionUseBlockedAt: null, phone: parsePhoneFacts(raw),
  } as unknown as PartnerAssessmentView);
  const body = (raw: Record<string, unknown>) => computeAshbyView({ view: view(raw), alwaysActs: true, webOrigin: 'https://hiku.example.com' });

  it('parsed closed: absent is the 0213 answer; a bad value makes it unreadable', () => {
    const plain = parsePhoneFacts(facts());
    expect(plain.ok && 'whatsapp' in plain.facts).toBe(false);
    const withWa = parsePhoneFacts(facts({ whatsapp: wa('asked') }));
    expect(withWa.ok && withWa.facts.whatsapp).toEqual({ lane: 'cold', state: 'asked', at: '2026-11-02T03:40:00+00:00', until: null, needsTeam: false });
    for (const bad of [wa('notice_sent', 'cold'), { ...wa('asked'), extra: 1 }, { ...wa('asked'), needs_team: 'no' }, null, 'asked']) {
      expect(parsePhoneFacts(facts({ whatsapp: bad })).ok).toBe(false);
    }
  });

  it('an open row carries one "WhatsApp" line; without the key the body is unchanged', () => {
    const before = body(facts());
    const after = body(facts({ whatsapp: wa('asked') }));
    expect(after.code).toBe(before.code);
    const extra = after.body!.metadata!.filter((m) => !before.body!.metadata?.some((x) => x.identifier === m.identifier));
    expect(extra).toEqual([{ identifier: 'whatsapp', label: 'WhatsApp', type: 'string', value: PHONE_WHATSAPP_SENTENCES.asked }]);
  });

  it('a cycle WhatsApp closed ends the row in plain words; Christy never called', () => {
    const ended = (reason: string) => body(facts({ engagement: { id: ENG, cycle: 1, state: 'cancelled', reason } }));
    expect(ended('whatsapp_not_interested').code).toBe('phone_not_interested');
    expect(ended('whatsapp_no_reply').body!.assessment_status!.description).toBe(PHONE_VIEW_WORDS.whatsappNoReply);
    expect(ended('whatsapp_undeliverable').body!.assessment_status!.description).toBe(PHONE_VIEW_WORDS.whatsappUndeliverable);
    expect(ended('whatsapp_opt_out').body!.assessment_status!.value).toBe(PHONE_VIEW_WORDS.whatsappOptOut);
    for (const r of ['whatsapp_not_interested', 'whatsapp_no_reply', 'whatsapp_undeliverable', 'whatsapp_opt_out']) {
      expect(ended(r).complete).toBe(true);
      expect(PHONE_PROGRESS_REASON_ALLOWLIST).toContain(r);
    }
  });
});

describe('the operator CLI', () => {
  it('status prints codes; switch reads the version and records the actor', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const store = fakeStore();
    expect(await runWhatsappAdmin(['status'], { store, out: (l) => out.push(l), err: (l) => err.push(l) })).toBe(0);
    expect(await runWhatsappAdmin(['switch', '--switch', 'cold', '--on', 'yes', '--actor', THREAD], { store, out: (l) => out.push(l), err: (l) => err.push(l) })).toBe(0);
    expect(store.calls.find((c) => c[0] === 'setSwitch')![1].slice(0, 4)).toEqual(['cold', true, 3, THREAD]);
    expect(await runWhatsappAdmin(['switch', '--switch', 'all', '--on', 'yes', '--actor', THREAD], { store, out: (l) => out.push(l), err: (l) => err.push(l) })).toBe(2);
    const refused = fakeStore({ setSwitch: async () => ({ status: 'sender_not_running' }) });
    expect(await runWhatsappAdmin(['switch', '--switch', 'cold', '--on', 'yes', '--actor', THREAD], { store: refused, out: (l) => out.push(l), err: (l) => err.push(l) })).toBe(1);
    expect(err.at(-1)).toBe('switch refused: sender_not_running');
  });

  it('F3: cold_rule can only be ended, with the actor; --on yes is refused before any call', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const store = fakeStore();
    const io = { store, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    expect(await runWhatsappAdmin(['switch', '--switch', 'cold_rule', '--on', 'yes', '--actor', THREAD], io)).toBe(2);
    expect(store.calls).toEqual([]);
    expect(await runWhatsappAdmin(['switch', '--switch', 'cold_rule', '--on', 'no', '--actor', THREAD], io)).toBe(0);
    expect(store.calls.find((c) => c[0] === 'setSwitch')![1].slice(0, 4)).toEqual(['cold_rule', false, 3, THREAD]);
    expect(out.at(-1)).toBe('cold rule ended for applications with no thread (version 4)');
    const busy = fakeStore({ setSwitch: async () => ({ status: 'switch_still_on' }) });
    expect(await runWhatsappAdmin(['switch', '--switch', 'cold_rule', '--on', 'no', '--actor', THREAD], { ...io, store: busy })).toBe(1);
    expect(err.at(-1)).toBe('switch refused: switch_still_on');
  });
});

describe('F9: a read before the migration is deployed', () => {
  const client = (error: { code?: string; message?: string } | null, data: unknown = null) =>
    ({ rpc: async () => ({ data, error }) }) as unknown as Parameters<typeof createSupabaseWhatsappStore>[0];

  it('a missing function is not_deployed: the panel read is an empty list; a real error stays an error', async () => {
    expect(isMissingFunction({ code: 'PGRST202', message: 'Could not find the function' })).toBe(true);
    expect(isMissingFunction({ code: '42883', message: 'function x does not exist' })).toBe(true);
    expect(isMissingFunction({ code: '57014', message: 'canceling statement' })).toBe(false);
    const missing = createSupabaseWhatsappStore(client({ code: 'PGRST202', message: 'Could not find the function screening_v2.whatsapp_candidate_view' }));
    expect(await missing.candidateView(THREAD)).toEqual({ first_name: null, threads: [] });
    expect(await missing.overview('2026-11-02T03:40:00Z')).toEqual({ status: 'not_deployed' });
    const broken = createSupabaseWhatsappStore(client({ code: '57014', message: 'canceling statement' }));
    expect(await broken.candidateView(THREAD)).toBeNull();
    expect(whatsappPanelThreads({ first_name: null, threads: [] }, null)).toEqual([]);
  });
});
