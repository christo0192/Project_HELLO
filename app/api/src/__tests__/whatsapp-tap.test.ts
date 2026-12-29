/**
 * M053 "Call me now" (tap to call): the WhatsApp TypeScript side, unit by unit.
 * Design C:/tmp/m053-tap-to-call/design.md 3.1, 4 and 6.2 (as amended by rulings.md: no pre-warm).
 * The SQL functions are 0230's; here their answers are doubles in the shapes of design 2.3 / 2.6.
 */
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asksForCallNow, classifyInbound, NOW_PHRASE_KEYS } from '../integrations/whatsapp/classify.js';
import { buildReplyBody, buildTemplateBody, createWhatsappClient, templateNameFor } from '../integrations/whatsapp/client.js';
import { describeWhatsappConfig, loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import { buttonPayload, panelText, parseButtonPayload, renderReply, templateKeyOf } from '../integrations/whatsapp/render.js';
import { christyTemplateKey, resetTapHalfOnCheckForTests, runSenderTick } from '../integrations/whatsapp/sender.js';
import {
  createSupabaseWhatsappStore,
  type ClaimedChat,
  type ClaimedMessage,
  type Json,
  type WhatsappStore,
} from '../integrations/whatsapp/store.js';
import {
  ALL_CANDIDATE_TEXTS,
  BUTTON_CALL_ME_NOW,
  REPLY_TAP_BOOKED,
  REPLY_TAP_CALLING,
  REPLY_TAP_CLOSED,
  REPLY_TAP_LAPSED,
  REPLY_CALL_CUT_OFF,
  REPLY_TAP_MISSED,
  REPLY_TAP_OFFER,
  REPLY_TAP_OFFER_HINDI,
  REPLY_TAP_OFFER_HINGLISH,
  REPLY_TAP_OUT_OF_HOURS,
  REPLY_TAP_SOON,
  REPLY_TAP_TOMORROW,
  TAP_CANDIDATE_TEXTS,
  WARM_TAP_TEMPLATE_BODY,
  chatLanguageOf,
  tapOfferText,
  templateSpec,
} from '../integrations/whatsapp/texts.js';
import { createWhatsappWebhookRouter, tapStampedCount } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, signMetaWebhook } from './support/fake-meta-whatsapp.js';

const THREAD = '7a000000-0000-4000-8000-0000000000a1';
const MSG = '7a000000-0000-4000-8000-0000000000b1';
const PHONE_ID = '1234567890';
const SECRET = 'app-secret-invented-one';
const DIGITS = '919999200001';

const LIVE_ENV = {
  WHATSAPP_ENABLED: 'true',
  WHATSAPP_ACCESS_TOKEN: 'token-invented-one',
  WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
  WHATSAPP_APP_SECRET: SECRET,
  WHATSAPP_VERIFY_TOKEN: 'verify-token-invented-one',
} as NodeJS.ProcessEnv;
const TAP_ENV = { ...LIVE_ENV, WHATSAPP_TAP_ENABLED: 'true', WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1' } as NodeJS.ProcessEnv;

/** A store that records every call; optional tap methods only when `over` gives them. */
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
    overview: rec('overview', { status: 'ok' } as Json),
    setSwitch: rec('setSwitch', { status: 'ok' } as Json),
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

const warmRow = (over: Partial<ClaimedMessage> = {}): ClaimedMessage => ({
  message_id: MSG,
  thread_id: THREAD,
  purpose: 'warm_notice',
  lane: 'warm',
  reply_code: null,
  phone_e164: `+${DIGITS}`,
  name: 'Asha Invented',
  job_title: 'Inside Sales Associate',
  text: null,
  ...over,
});

// ── classify ─────────────────────────────────────────────────────────────────────────────────────

const NOW_EXAMPLES = [
  'call me now', 'Call me now please', 'Call me right now!', 'can you call me now?', 'Yes, call me now',
  "I'm free now", 'i am free now', 'Free now', 'I am available now', 'I can talk now',
  'now is fine', 'yes now', 'OK call me now', 'abhi call karo', 'Abhi call kar do', 'call karo abhi',
  'abi call karo', 'main abhi free hoon', 'abhi free hu', 'abhi baat kar sakte hai', 'haan abhi call karo',
  'अभी कॉल करो', 'मैं अभी फ्री हूँ', 'sir please call me now', 'i am fre now',
];
const NEVER_NOW = [
  'not now', 'abhi nahi', 'busy now', 'call me later', "can't talk now", 'stop calling now', 'call me tomorrow',
  'call me in an hour', 'yes', 'call me', 'ok', 'interested', 'stop', 'no', 'now?', 'what is the salary now',
  'free now? not really', 'i am free tomorrow', 'i am free in the evening', 'abhi nahi baad mein', 'kal call karo',
  'free now but call tomorrow', 'dont call now', 'not free now', 'अभी नहीं', '',
  // FX-3: bare or ambiguous (no longer requests)
  "I'm ready", 'ready now', 'abhi', 'free hoon', 'अभी',
];

// FX-3 (review finding 3): the review's phrase run plus more Hinglish and Hindi negatives, each with the
// value the detector must give. A question is a request only as "can you call (me) now?".
const FX3_TABLE: ReadonlyArray<readonly [string, boolean]> = [
  ['call me now', true], ['Call me now please', true], ['call me right now', true], ['call now', true],
  ['you can call me now', true], ['can you call me now?', true], ['Can you call now?', true], ['can you call me now', true],
  ['yes call me now', true], ['ok call me now', true], ['okay, call me now', true], ["I'm free now", true],
  ['i am free now', true], ['free now', true], ['I am available now', true], ['im available now', true],
  ['I can talk now', true], ['abhi call karo', true], ['abhi call kar do', true], ['abhi call kar lo', true],
  ['call karo abhi', true], ['abhi free hoon', true], ['main abhi free hoon', true], ['abhi baat kar sakte hai', true],
  ['haan abhi call karo', true], ['अभी कॉल करो', true], ['अभी कॉल कर दो', true], ['मैं अभी फ्री हूँ', true],
  ['अभी बात कर सकते हैं', true],
  // the review's false positives, now false
  ['abhi?', false], ['Abhi', false], ['abhi', false], ['अभी', false], ['अभी?', false], ['free now?', false],
  ['I am free', false], ['im free', false], ['I am ready', false], ['im ready', false], ['ready now', false],
  ['call me now?', false], ['free hoon', false],
  // the review's correct negatives stay false
  ['now I am busy', false], ['not free now', false], ['call me now? no', false], ['I am free tomorrow', false],
  ['free hoon kal', false], ['abhi nahi', false], ["don't call me now", false], ['अभी नहीं', false],
  // more Hinglish and Hindi negatives
  ['abhi busy hoon', false], ['abhi nahi baad mein call karo', false], ['abhi mat karo', false], ['abhi free nahi hoon', false],
  ['kal call karo', false], ['shaam ko call karo', false], ['abhi meeting mein hoon', false], ['kya abhi call karoge?', false],
  ['abhi call kar sakte ho?', false], ['अभी व्यस्त हूँ', false], ['अभी कॉल मत करो', false], ['कल कॉल करो', false],
  ['क्या अभी कॉल करोगे?', false], ['अभी फ्री नहीं हूँ', false], ['baad mein', false], ['free ho?', false],
];

describe('classify: asksForCallNow (design 4.4)', () => {
  it('every listed now phrase and its common spellings ask for the call now', () => {
    for (const t of NOW_EXAMPLES) expect(asksForCallNow(t), t).toBe(true);
  });

  it('never now: negation, delay, stop, tomorrow, plain yes, questions and empty', () => {
    for (const t of NEVER_NOW) expect(asksForCallNow(t), t).toBe(false);
  });

  it('FX-3: the phrase table (questions and bare words are not requests)', () => {
    expect(FX3_TABLE.length).toBeGreaterThanOrEqual(50);
    const wrong = FX3_TABLE.filter(([t, want]) => asksForCallNow(t) !== want).map(([t]) => t);
    expect(wrong).toEqual([]);
  });

  it('classifyInbound keeps its class for every now phrase (yes or other; never stop, no or tomorrow)', () => {
    // Pinned classes: the tap flag rides on these unchanged.
    expect(classifyInbound('call me now')).toBe('yes');
    expect(classifyInbound('yes call me now')).toBe('yes');
    expect(classifyInbound("I'm free now")).toBe('other');
    expect(classifyInbound('abhi call karo')).toBe('other');
    expect(classifyInbound('abi')).toBe('other');
    expect(classifyInbound('fre')).toBe('other');
    for (const t of NOW_EXAMPLES) expect(['yes', 'other'], t).toContain(classifyInbound(t));
    for (const key of NOW_PHRASE_KEYS) expect(['yes', 'other'], key).toContain(classifyInbound(key));
  });

  it('the never-now list keeps today\'s classes (stop wins, tomorrow stays tomorrow)', () => {
    expect(classifyInbound('stop calling now')).toBe('stop_maybe');
    expect(classifyInbound('call me tomorrow')).toBe('tomorrow');
    expect(classifyInbound('call me')).toBe('yes');
  });

  it('never throws on odd input', () => {
    for (const v of [undefined, null, 42, {}, 'x'.repeat(10_000)]) expect(asksForCallNow(v as unknown as string)).toBe(false);
  });
});

// ── inbound and payloads ─────────────────────────────────────────────────────────────────────────

const msgBody = (message: Record<string, unknown>) =>
  metaInboundBody(PHONE_ID, DIGITS, { id: 'wamid.in.1', timestamp: '1762054800', ...message });

describe('inbound: a now button and a typed now phrase', () => {
  it('parses wa1:now:<thread>; refuses a bad thread', () => {
    expect(parseButtonPayload(`wa1:now:${THREAD}`)).toEqual({ choice: 'now', threadId: THREAD });
    expect(buttonPayload('now', THREAD)).toBe(`wa1:now:${THREAD}`);
    expect(parseButtonPayload('wa1:now:not-a-thread')).toBeNull();
    expect(parseButtonPayload(`wa1:nowx:${THREAD}`)).toBeNull();
  });

  it('a Call me now button becomes choice yes + tap (the database never sees "now")', () => {
    for (const message of [
      { type: 'button', button: { payload: `wa1:now:${THREAD}`, text: BUTTON_CALL_ME_NOW } },
      { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `wa1:now:${THREAD}`, title: BUTTON_CALL_ME_NOW } } },
    ]) {
      const [item] = parseWebhook(msgBody(message), PHONE_ID).messages;
      expect(item).toMatchObject({ kind: 'button', choice: 'yes', tap: true, thread_hint: THREAD, label: BUTTON_CALL_ME_NOW });
    }
  });

  it('other buttons are exactly today\'s (no tap key)', () => {
    const [item] = parseWebhook(msgBody({ type: 'button', button: { payload: `wa1:yes:${THREAD}`, text: 'Yes, call me' } }), PHONE_ID).messages;
    expect(item).toMatchObject({ kind: 'button', choice: 'yes', thread_hint: THREAD });
    expect(item).not.toHaveProperty('tap');
  });

  it('a typed now phrase keeps its class and adds tap: true; a plain yes adds nothing', () => {
    const typed = (text: string) => parseWebhook(msgBody({ type: 'text', text: { body: text } }), PHONE_ID).messages[0]!;
    expect(typed('abhi call karo')).toMatchObject({ kind: 'text', class: 'other', tap: true, text: 'abhi call karo' });
    expect(typed('call me now')).toMatchObject({ kind: 'text', class: 'yes', tap: true, call_ask: true });
    expect(typed('call me')).not.toHaveProperty('tap');
    expect(typed('yes')).not.toHaveProperty('tap');
    expect(typed('not now')).not.toHaveProperty('tap');
  });
});

// ── render ───────────────────────────────────────────────────────────────────────────────────────

describe('render: tap reply codes (design 2.6)', () => {
  const textCodes: [string, string][] = [
    ['tap_calling', REPLY_TAP_CALLING], ['tap_soon', REPLY_TAP_SOON], ['tap_out_of_hours', REPLY_TAP_OUT_OF_HOURS],
    ['tap_tomorrow', REPLY_TAP_TOMORROW], ['tap_booked', REPLY_TAP_BOOKED], ['tap_closed', REPLY_TAP_CLOSED],
  ];

  it('fixed replies are text, with no handoff contact appended', () => {
    for (const [code, body] of textCodes) expect(renderReply(code, 'jobs@invented.example')).toEqual({ kind: 'text', body });
  });

  it('missed and lapsed carry the one Call me now button', () => {
    const one = [{ label: BUTTON_CALL_ME_NOW, choice: 'now' }];
    expect(renderReply('tap_missed', null)).toEqual({ kind: 'buttons', body: REPLY_TAP_MISSED, buttons: one });
    expect(renderReply('tap_lapsed', null)).toEqual({ kind: 'buttons', body: REPLY_TAP_LAPSED, buttons: one });
  });

  it('0270: a call that got cut off: the owner\'s sentence with the same button, in English for a Hinglish chat too', () => {
    const want = { kind: 'buttons', body: "Looks like our call got cut off. Tap Call me now when you're free and I'll call you back.", buttons: [{ label: BUTTON_CALL_ME_NOW, choice: 'now' }] };
    expect(REPLY_CALL_CUT_OFF).toBe(want.body);
    expect(TAP_CANDIDATE_TEXTS).toContain(REPLY_CALL_CUT_OFF);
    expect(renderReply('call_cut_off', 'jobs@invented.example')).toEqual(want);
    for (const voice of ['en', 'hi'] as const) expect(renderReply('call_cut_off', null, null, { voice })).toEqual(want);
    expect(panelText('text', 'call_cut_off', null, null, null, null)).toBe(want.body);
  });

  it('chat_tap: the stored words with the button; nothing when the words are empty', () => {
    expect(renderReply('chat_tap', null, REPLY_TAP_OFFER)).toEqual({ kind: 'buttons', body: REPLY_TAP_OFFER, buttons: [{ label: BUTTON_CALL_ME_NOW, choice: 'now' }] });
    expect(renderReply('chat_tap', null, '  ')).toBeNull();
    expect(renderReply('chat_tap', null, null)).toBeNull();
    // `chat` itself stays plain text (rulings R-1: no button under every reply).
    expect(renderReply('chat', null, 'Hello')).toEqual({ kind: 'text', body: 'Hello' });
  });

  it('button titles fit 20 characters, bodies 1024; payloads say now', () => {
    for (const code of ['tap_missed', 'tap_lapsed', 'call_cut_off']) {
      const r = renderReply(code, null)!;
      expect(r.kind).toBe('buttons');
      if (r.kind !== 'buttons') continue;
      for (const b of r.buttons) expect(b.label.length).toBeLessThanOrEqual(20);
      expect(r.body.length).toBeLessThanOrEqual(1024);
      const body = buildReplyBody(DIGITS, THREAD, r) as { interactive: { action: { buttons: { reply: { id: string; title: string } }[] } } };
      expect(body.interactive.action.buttons).toEqual([{ type: 'reply', reply: { id: `wa1:now:${THREAD}`, title: 'Call me now' } }]);
    }
    for (const t of TAP_CANDIDATE_TEXTS) expect(t.length).toBeLessThanOrEqual(1024);
  });

  it('the panel shows the tap template, tap replies and chat_tap words', () => {
    expect(templateKeyOf('warm_tap')).toBe('warm_tap');
    expect(panelText('template', 'warm_tap', null, 'Asha', 'Inside Sales Associate', null)).toBe(
      WARM_TAP_TEMPLATE_BODY.replace('{{1}}', 'Asha').replace('{{2}}', 'Inside Sales Associate'),
    );
    expect(panelText('text', 'tap_calling', null, null, null, null)).toBe(REPLY_TAP_CALLING);
    expect(panelText('text', 'chat_tap', 'Shall I call?', null, null, null)).toBe('Shall I call?');
    expect(panelText('text', 'tap_missed', null, null, null, null)).toBe(REPLY_TAP_MISSED);
  });
});

// ── texts ────────────────────────────────────────────────────────────────────────────────────────

describe('texts: tap words', () => {
  it('the offer follows the candidate\'s language', () => {
    expect(tapOfferText('en')).toBe(REPLY_TAP_OFFER);
    expect(tapOfferText('hinglish')).toBe(REPLY_TAP_OFFER_HINGLISH);
    expect(tapOfferText('hi')).toBe(REPLY_TAP_OFFER_HINDI);
    expect(tapOfferText(chatLanguageOf('kya aap abhi call kar sakte hai'))).toBe(REPLY_TAP_OFFER_HINGLISH);
    expect(tapOfferText(chatLanguageOf('क्या आप अभी कॉल कर सकते हैं'))).toBe(REPLY_TAP_OFFER_HINDI);
  });

  it('the tap template: no default name, three quick replies now / tomorrow / stop, not approved', () => {
    const t = templateSpec('warm_tap');
    expect(t).toMatchObject({ key: 'warm_tap', name: '', language: 'en', category: 'UTILITY', envName: 'WHATSAPP_TEMPLATE_WARM_TAP', approved: false });
    expect(t.buttons.map((b) => (b.type === 'quick_reply' ? [b.index, b.choice, b.label] : null))).toEqual([
      [0, 'now', 'Call me now'], [1, 'tomorrow', 'Call me tomorrow'], [2, 'stop', "Don't call me"],
    ]);
    for (const b of t.buttons) expect(b.label.length).toBeLessThanOrEqual(25);
    expect(t.body.length).toBeLessThanOrEqual(1024);
  });

  it('every tap text is a candidate text (house rules run on it); 9 AM / 9 PM is the calling window', () => {
    for (const t of TAP_CANDIDATE_TEXTS) expect(ALL_CANDIDATE_TEXTS).toContain(t);
    for (const t of [REPLY_TAP_SOON, REPLY_TAP_OUT_OF_HOURS, REPLY_TAP_TOMORROW]) expect(t).toMatch(/9 AM/);
    // The words assume the 09:00 to 21:00 IST window (phone_ist_window_open_at / _close_at, defined once in 0042).
    const win = readFileSync(new URL('../../../supabase/migrations/0042_phone_screening.sql', import.meta.url), 'utf8');
    expect(win).toMatch(/phone_ist_window_open_at\(\)\s+returns time[\s\S]{0,120}?select time '09:00:00'/);
    expect(win).toMatch(/phone_ist_window_close_at\(\)\s+returns time[\s\S]{0,120}?select time '21:00:00'/);
  });
});

// ── client and config ────────────────────────────────────────────────────────────────────────────

describe('client and config: the tap template is sent only by name', () => {
  it('config: off by default; on only with exactly "true"; a bad name is null', () => {
    expect(loadWhatsappConfig({})).toMatchObject({ tapEnabled: false, templateWarmTap: null });
    expect(loadWhatsappConfig({ WHATSAPP_TAP_ENABLED: 'TRUE' }).tapEnabled).toBe(false);
    expect(loadWhatsappConfig({ WHATSAPP_TAP_ENABLED: '1' }).tapEnabled).toBe(false);
    expect(loadWhatsappConfig({ WHATSAPP_TAP_ENABLED: 'true' }).tapEnabled).toBe(true);
    expect(loadWhatsappConfig({ WHATSAPP_TEMPLATE_WARM_TAP: 'Bad Name!' }).templateWarmTap).toBeNull();
    expect(loadWhatsappConfig({ WHATSAPP_TEMPLATE_WARM_TAP: ' christy_warm_tap_v1 ' }).templateWarmTap).toBe('christy_warm_tap_v1');
    expect(describeWhatsappConfig(loadWhatsappConfig({}))).toMatchObject({ tapEnabled: false, warmTap: false });
    expect(describeWhatsappConfig(loadWhatsappConfig(TAP_ENV))).toMatchObject({ tapEnabled: true, warmTap: true });
  });

  it('config.ts names both settings for the env-contract checker', () => {
    const src = readFileSync(new URL('../integrations/whatsapp/config.ts', import.meta.url), 'utf8');
    expect(src).toContain('process.env.WHATSAPP_TAP_ENABLED');
    expect(src).toContain('process.env.WHATSAPP_TEMPLATE_WARM_TAP');
  });

  it('templateNameFor(warm_tap): null when unset (never the warm override), the setting when set', () => {
    const plain = loadWhatsappConfig({ ...LIVE_ENV, WHATSAPP_TEMPLATE_WARM: 'christy_warm_custom', WHATSAPP_TEMPLATE_LEXY_REMINDER: 'lexy_r1_reminder_v1' });
    expect(templateNameFor(plain, 'warm_tap')).toBeNull();
    expect(templateNameFor(plain, 'warm')).toBe('christy_warm_custom');
    expect(templateNameFor(plain, 'lexy_reminder')).toBe('lexy_r1_reminder_v1');
    expect(templateNameFor(loadWhatsappConfig(TAP_ENV), 'warm_tap')).toBe('christy_warm_tap_v1');
    expect(buildTemplateBody(plain, DIGITS, 'warm_tap', THREAD, 'Asha', 'X')).toBeNull();
  });

  it('buildTemplateBody(warm_tap): three quick replies with payloads now / tomorrow / stop at their index', () => {
    const body = buildTemplateBody(loadWhatsappConfig(TAP_ENV), DIGITS, 'warm_tap', THREAD, 'Asha', 'Inside Sales Associate') as {
      template: { name: string; language: { code: string }; components: { type: string; index?: string; parameters: { type: string; text?: string; payload?: string }[] }[] };
    };
    expect(body.template.name).toBe('christy_warm_tap_v1');
    expect(body.template.language.code).toBe('en');
    expect(body.template.components[0]).toEqual({ type: 'body', parameters: [{ type: 'text', text: 'Asha' }, { type: 'text', text: 'Inside Sales Associate' }] });
    expect(body.template.components.slice(1).map((c) => [c.index, c.parameters[0]!.payload])).toEqual([
      ['0', `wa1:now:${THREAD}`], ['1', `wa1:tomorrow:${THREAD}`], ['2', `wa1:stop:${THREAD}`],
    ]);
  });

  it('sendTemplate(warm_tap) with no name answers no_template and calls nothing', async () => {
    const fetch = vi.fn();
    const client = createWhatsappClient(loadWhatsappConfig(LIVE_ENV), { fetch });
    expect(await client.sendTemplate(`+${DIGITS}`, 'warm_tap', THREAD, 'Asha', 'X')).toEqual({ ok: false, kind: 'other', code: 'no_template' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

// ── store ────────────────────────────────────────────────────────────────────────────────────────

function rpcDouble(answers: Record<string, { data?: unknown; error?: unknown; throws?: boolean }>) {
  const calls: [string, Record<string, unknown>][] = [];
  const client = {
    async rpc(fn: string, args: Record<string, unknown>) {
      calls.push([fn, args]);
      const a = answers[fn] ?? { data: null };
      if (a.throws) throw new Error('boom');
      return { data: a.data ?? null, error: a.error ?? null };
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

describe('store: the tap RPCs (design 2.3)', () => {
  const NOW = '2026-12-22T05:00:00.000Z';

  it('calls each function with its named arguments', async () => {
    const { client, calls } = rpcDouble({
      whatsapp_tap_choose: { data: 'tap' },
      whatsapp_tap_followups: { data: { status: 'ok', missed: 2, lapsed: 1, reached: 3 } },
      whatsapp_chat_settle_tap: { data: { status: 'ok', sent: 'chat_tap', tap: true } },
      whatsapp_tap_offerable: { data: true },
      whatsapp_tap_overview: { data: { tap_on: false, tap_wait_minutes: 120, version: 4, today: {} } },
      set_whatsapp_tap_switch: { data: { status: 'ok', version: 5 } },
    });
    const s = createSupabaseWhatsappStore(client);
    expect(await s.tapChoose!(MSG, true, NOW)).toBe('tap');
    expect(await s.tapFollowups!(NOW, 20)).toEqual({ status: 'ok', missed: 2, lapsed: 1, reached: 3 });
    expect(await s.chatSettleTap!(THREAD, NOW, 'reply', 'Shall I?', null, NOW)).toEqual({ status: 'ok', sent: 'chat_tap', tap: true });
    expect(await s.tapOfferable!(THREAD, NOW)).toBe(true);
    expect(await s.tapOverview!(NOW)).toMatchObject({ tap_on: false, tap_wait_minutes: 120 });
    expect(await s.setTapSwitch!(true, null, 4, 'u-1', NOW)).toEqual({ status: 'ok', version: 5 });
    expect(calls).toEqual([
      ['whatsapp_tap_choose', { p_message_id: MSG, p_template_ready: true, p_now: NOW }],
      ['whatsapp_tap_followups', { p_now: NOW, p_limit: 20 }],
      ['whatsapp_chat_settle_tap', { p_thread_id: THREAD, p_claimed_at: NOW, p_kind: 'reply', p_text: 'Shall I?', p_action: null, p_now: NOW }],
      ['whatsapp_tap_offerable', { p_thread_id: THREAD, p_now: NOW }],
      ['whatsapp_tap_overview', { p_now: NOW }],
      ['set_whatsapp_tap_switch', { p_on: true, p_wait_minutes: null, p_expected_version: 4, p_actor: 'u-1', p_now: NOW }],
    ]);
  });

  it('failures: choose = error, offerable = false, followups carry the status; never throws', async () => {
    const missing = { code: 'PGRST202', message: 'Could not find the function' };
    const a = createSupabaseWhatsappStore(rpcDouble({
      whatsapp_tap_choose: { error: missing },
      whatsapp_tap_followups: { error: missing },
      whatsapp_tap_offerable: { error: { code: 'XX000', message: 'x' } },
    }).client);
    expect(await a.tapChoose!(MSG, true, NOW)).toBe('error');
    expect(await a.tapFollowups!(NOW, 20)).toEqual({ status: 'not_deployed' });
    expect(await a.tapOfferable!(THREAD, NOW)).toBe(false);
    const b = createSupabaseWhatsappStore(rpcDouble({
      whatsapp_tap_choose: { throws: true }, whatsapp_tap_followups: { throws: true }, whatsapp_tap_offerable: { throws: true },
    }).client);
    expect(await b.tapChoose!(MSG, true, NOW)).toBe('error');
    expect(await b.tapFollowups!(NOW, 20)).toEqual({ status: 'db_error' });
    expect(await b.tapOfferable!(THREAD, NOW)).toBe(false);
    const c = createSupabaseWhatsappStore(rpcDouble({
      whatsapp_tap_choose: { data: 'maybe' }, whatsapp_tap_offerable: { data: 'true' }, whatsapp_tap_followups: { data: { status: 'ok', missed: -1, lapsed: 'x' } },
    }).client);
    expect(await c.tapChoose!(MSG, true, NOW)).toBe('error');
    expect(await c.tapOfferable!(THREAD, NOW)).toBe(false);
    expect(await c.tapFollowups!(NOW, 20)).toEqual({ status: 'ok' });
  });
});

// ── sender ───────────────────────────────────────────────────────────────────────────────────────

describe('sender: the tap template choice and the follow-ups', () => {
  const tick = (store: WhatsappStore, env: NodeJS.ProcessEnv, log?: (e: string, f: Record<string, unknown>) => void, sent: unknown[] = []) =>
    runSenderTick({
      store,
      client: {
        async sendTemplate(...args: unknown[]) {
          sent.push(['template', ...args]);
          return { ok: true as const, messageId: 'wamid.x' };
        },
        async sendReply(...args: unknown[]) {
          sent.push(['reply', ...args]);
          return { ok: true as const, messageId: 'wamid.y' };
        },
      },
      config: () => loadWhatsappConfig(env),
      firstMessagesActive: () => false,
      clock: () => new Date('2026-12-22T05:00:00Z'),
      ...(log ? { log: log as (e: string, f: Record<string, string | number | boolean>) => void } : {}),
    });

  it('christyTemplateKey: warm_tap only when armed, named and the database answers tap', async () => {
    const cfgOn = loadWhatsappConfig(TAP_ENV);
    const now = '2026-12-22T05:00:00Z';
    expect(await christyTemplateKey(fakeStore({ tapChoose: async () => 'tap' }), cfgOn, warmRow(), now)).toBe('warm_tap');
    for (const answer of ['plain', 'not_found', 'error'] as const) {
      expect(await christyTemplateKey(fakeStore({ tapChoose: async () => answer }), cfgOn, warmRow(), now)).toBe('warm');
    }
    expect(await christyTemplateKey(fakeStore({ tapChoose: async () => { throw new Error('x'); } }), cfgOn, warmRow(), now)).toBe('warm');
    // A store without the method (an older double): today's template.
    expect(await christyTemplateKey(fakeStore(), cfgOn, warmRow(), now)).toBe('warm');
    expect(await christyTemplateKey(fakeStore({ tapChoose: async () => 'tap' }), cfgOn, warmRow({ lane: 'cold', purpose: 'cold_question' }), now)).toBe('cold');
    // Off, or no template name: the database is never asked.
    for (const env of [LIVE_ENV, { ...LIVE_ENV, WHATSAPP_TAP_ENABLED: 'true' }, { ...LIVE_ENV, WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1' }]) {
      const s = fakeStore({ tapChoose: async () => 'tap' });
      expect(await christyTemplateKey(s, loadWhatsappConfig(env as NodeJS.ProcessEnv), warmRow(), now)).toBe('warm');
      expect(s.calls).toEqual([]);
    }
  });

  it('a claimed warm notice goes as warm_tap when tapChoose says tap, with the claim\'s message id', async () => {
    const sent: unknown[] = [];
    const s = fakeStore({ claim: async () => ({ status: 'ok', items: [warmRow()] }), tapChoose: async () => 'tap', tapFollowups: async () => ({ status: 'ok' }) });
    const r = await tick(s, TAP_ENV, undefined, sent);
    expect(r.sent).toBe(1);
    expect(sent).toEqual([['template', `+${DIGITS}`, 'warm_tap', THREAD, 'Asha', 'Inside Sales Associate']]);
    expect(s.calls.find((c) => c[0] === 'tapChoose')![1]).toEqual([MSG, true, '2026-12-22T05:00:00.000Z']);
  });

  it('follow-ups run once per tick BEFORE the claim when armed; never when off', async () => {
    const on = fakeStore({ tapFollowups: async () => ({ status: 'ok', missed: 1 }) });
    await tick(on, TAP_ENV);
    const names = on.calls.map((c) => c[0]);
    expect(names.filter((n) => n === 'tapFollowups')).toHaveLength(1);
    expect(names.indexOf('tapFollowups')).toBeLessThan(names.indexOf('claim'));
    expect(on.calls.find((c) => c[0] === 'tapFollowups')![1]).toEqual(['2026-12-22T05:00:00.000Z', 20]);

    const off = fakeStore({ tapFollowups: async () => ({ status: 'ok' }), tapChoose: async () => 'tap' });
    await tick(off, { ...LIVE_ENV, WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1' });
    expect(off.calls.map((c) => c[0])).not.toContain('tapFollowups');
    expect(off.calls.map((c) => c[0])).not.toContain('tapChoose');
  });

  it('a failed follow-up logs its code only and the tick goes on', async () => {
    const events: [string, Record<string, unknown>][] = [];
    const log = (e: string, f: Record<string, unknown>) => events.push([e, f]);
    await tick(fakeStore({ tapFollowups: async () => ({ status: 'db_error' }) }), TAP_ENV, log);
    await tick(fakeStore({ tapFollowups: async () => { throw new Error('secret words'); } }), TAP_ENV, log);
    expect(events).toEqual([
      ['whatsapp_tap_followups_error', { code: 'db_error' }],
      ['whatsapp_tap_followups_error', { code: 'thrown' }],
    ]);
  });

  it('FX-8: half on (database switch on, env unset): one code line per process, no data; armed or off: never asked', async () => {
    resetTapHalfOnCheckForTests();
    const events: [string, Record<string, unknown>][] = [];
    const log = (e: string, f: Record<string, unknown>) => events.push([e, f]);
    const half = fakeStore({ tapOverview: async () => ({ status: 'ok', tap_on: true }) });
    await tick(half, LIVE_ENV, log);
    await tick(half, LIVE_ENV, log);
    expect(events).toEqual([['whatsapp_tap_half_on', {}]]);
    expect(half.calls.filter((c) => c[0] === 'tapOverview')).toHaveLength(1);

    resetTapHalfOnCheckForTests();
    const events2: [string, Record<string, unknown>][] = [];
    await tick(fakeStore({ tapOverview: async () => ({ status: 'ok', tap_on: false }) }), LIVE_ENV, (e, f) => events2.push([e, f]));
    resetTapHalfOnCheckForTests();
    await tick(fakeStore({ tapOverview: async () => { throw new Error('x'); } }), LIVE_ENV, (e, f) => events2.push([e, f]));
    expect(events2).toEqual([]);

    resetTapHalfOnCheckForTests();
    const armed = fakeStore({ tapOverview: async () => ({ status: 'ok', tap_on: true }), tapFollowups: async () => ({ status: 'ok' }) });
    await tick(armed, TAP_ENV);
    expect(armed.calls.map((c) => c[0])).not.toContain('tapOverview');
  });

  it('follow-up replies render with the button and go through sendReply', async () => {
    const sent: unknown[] = [];
    const row = warmRow({ purpose: 'reply', reply_code: 'tap_missed' });
    await tick(fakeStore({ claim: async () => ({ status: 'ok', items: [row] }) }), TAP_ENV, undefined, sent);
    expect(sent).toEqual([['reply', `+${DIGITS}`, THREAD, { kind: 'buttons', body: REPLY_TAP_MISSED, buttons: [{ label: BUTTON_CALL_ME_NOW, choice: 'now' }] }]]);
  });
});

// ── webhook ──────────────────────────────────────────────────────────────────────────────────────

describe('webhook: wakes the due pass only on a stamped tap (challenge M7)', () => {
  afterEach(() => vi.restoreAllMocks());

  const post = (store: WhatsappStore, wakeDue: () => void, body: unknown) => {
    const app = express();
    app.use('/wa', createWhatsappWebhookRouter({ config: () => loadWhatsappConfig(LIVE_ENV), store: () => store, clock: () => new Date('2026-12-22T05:00:00Z'), wakeDue }));
    const raw = JSON.stringify(body);
    return request(app).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
  };
  const nowButton = msgBody({ type: 'button', button: { payload: `wa1:now:${THREAD}`, text: BUTTON_CALL_ME_NOW } });

  it('tapStampedCount reads actions.tap_stamped only', () => {
    expect(tapStampedCount({ status: 'ok', actions: { tap_stamped: 1 } })).toBe(1);
    expect(tapStampedCount({ status: 'ok', actions: { tap_stamped: '2' } })).toBe(2);
    for (const a of [{ status: 'ok' }, { actions: { tap_soon: 1 } }, { actions: { tap_stamped: 0 } }, { actions: null }, { actions: [1] }, null, 'x']) {
      expect(tapStampedCount(a)).toBe(0);
    }
  });

  it('tap_stamped > 0: the wake goes after the write; the item sent is choice yes + tap', async () => {
    const wakeDue = vi.fn();
    const store = fakeStore({ recordInbound: async () => ({ status: 'ok', actions: { tap_stamped: 1 } }) });
    const r = await post(store, wakeDue, nowButton);
    expect(r.status).toBe(200);
    expect(wakeDue).toHaveBeenCalledTimes(1);
    const [items] = store.calls.find((c) => c[0] === 'recordInbound')![1] as [Record<string, unknown>[]];
    expect(items[0]).toMatchObject({ kind: 'button', choice: 'yes', tap: true, thread_hint: THREAD });
  });

  it('no stamp (soon, out of hours, today\'s yes): no wake', async () => {
    for (const answer of [{ status: 'ok', actions: { tap_soon: 1 } }, { status: 'ok', actions: { yes: 1 } }, { status: 'ok' }]) {
      const wakeDue = vi.fn();
      const r = await post(fakeStore({ recordInbound: async () => answer }), wakeDue, nowButton);
      expect(r.status).toBe(200);
      expect(wakeDue).not.toHaveBeenCalled();
    }
  });

  it('a wake that throws never breaks the answer; a failed write is a 500 and wakes nothing', async () => {
    const throwing = () => { throw new Error('bus down'); };
    const ok = await post(fakeStore({ recordInbound: async () => ({ status: 'ok', actions: { tap_stamped: 1 } }) }), throwing, nowButton);
    expect(ok.status).toBe(200);
    const wakeDue = vi.fn();
    const bad = await post(fakeStore({ recordInbound: async () => ({ status: 'db_error', actions: { tap_stamped: 1 } }) }), wakeDue, nowButton);
    expect(bad.status).toBe(500);
    expect(wakeDue).not.toHaveBeenCalled();
  });
});
