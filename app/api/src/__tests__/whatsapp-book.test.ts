/**
 * M063 "book a call time": the WhatsApp TypeScript side (payloads, replies, the Meta list message, the
 * inbound items, the webhook, the store calls). Contract: C:/tmp/m063-wa-schedule/spec.md 3.9, 5, 6, 8.
 * The SQL is 0246's; here its answers are doubles in the contract's shapes.
 */
import express from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { buildReplyBody } from '../integrations/whatsapp/client.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import {
  bookPayload,
  buttonPayload,
  panelText,
  parseButtonPayload,
  renderReply,
  type OutgoingReply,
} from '../integrations/whatsapp/render.js';
import {
  bookStatusOf,
  createSupabaseWhatsappStaffStore,
  createSupabaseWhatsappStore,
  type ClaimedChat,
  type ClaimedMessage,
  type Json,
  type WhatsappStore,
} from '../integrations/whatsapp/store.js';
import {
  ALL_CANDIDATE_TEXTS,
  BOOK_CANDIDATE_TEXTS,
  BUTTON_BOOK_YES,
  BUTTON_CANCEL_TIME,
  BUTTON_CHANGE_TIME,
  BUTTON_DONT_CALL_ME,
  BUTTON_OTHER_TIMES,
  BUTTON_SEE_TIMES,
  REPLY_BOOK_NONE,
  bookText,
  confirmationFor,
} from '../integrations/whatsapp/texts.js';
import { createWhatsappWebhookRouter } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, signMetaWebhook } from './support/fake-meta-whatsapp.js';

const THREAD = '7a000000-0000-4000-8000-0000000000b1';
const PHONE_ID = '1234567890';
const SECRET = 'app-secret-invented-one';
const DIGITS = '919999200001';
/** Thu 24 Dec 2026 14:10 IST. */
const NOW = '2026-12-24T08:40:00.000Z';

const LIVE_ENV = {
  WHATSAPP_ENABLED: 'true',
  WHATSAPP_ACCESS_TOKEN: 'token-invented-one',
  WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
  WHATSAPP_APP_SECRET: SECRET,
  WHATSAPP_VERIFY_TOKEN: 'verify-token-invented-one',
} as NodeJS.ProcessEnv;
const BOOK_ENV = { ...LIVE_ENV, WHATSAPP_BOOK_ENABLED: 'true' } as NodeJS.ProcessEnv;

// ── texts ────────────────────────────────────────────────────────────────────────────────────────

describe('M063 texts (spec 6), word for word', () => {
  it('the 17 texts, in ALL_CANDIDATE_TEXTS', () => {
    expect(BOOK_CANDIDATE_TEXTS).toEqual([
      'Yes, call then',
      'Other times',
      'Change time',
      'Cancel this time',
      'See times',
      'Shall I call you on {day} at {time}? Please tap Yes, call then, or Other times to pick another time.',
      "Done. I'll call you on {day}, around {time}. To move it, tap Change time.",
      "Done. I've moved your call to {day}, around {time}. To move it again, tap Change time.",
      'Your call is booked for {day}, around {time}. To move it, tap Change time.',
      "You already have a call booked for {day}, around {time}. I can't change it here. Our hiring team will see your message.",
      "Done, I've cancelled that time. I'll call you tomorrow instead, between 9 AM and 9 PM. To pick a time yourself, tap Other times.",
      'Which time suits you? Tap See times to pick one, or type a time, for example: tomorrow 11 am.',
      "Sorry, I can't book that time. Tap See times to pick another time.",
      'Sorry, that time is no longer free. Tap See times to pick another time.',
      'I can call only between 9 AM and 9 PM. Tap See times to pick a time.',
      'I can book a call only for today or the next 3 days. Tap See times to pick a time.',
      "Sorry, I can't book a call time for you right now. Our hiring team will see your message.",
    ]);
    for (const t of BOOK_CANDIDATE_TEXTS) expect(ALL_CANDIDATE_TEXTS).toContain(t);
  });
  it('ASCII only, no long dash, buttons within 20, bodies within 160; no promise of selection or pay', () => {
    for (const t of BOOK_CANDIDATE_TEXTS) {
      expect(/^[\x20-\x7e]+$/.test(t), t).toBe(true);
      expect(t.length).toBeLessThanOrEqual(160);
      expect(t).not.toMatch(/selected|shortlist|result|salary|lpa|\brs\b|inr|someone will (call|contact)/i);
    }
    for (const b of [BUTTON_BOOK_YES, BUTTON_OTHER_TIMES, BUTTON_CHANGE_TIME, BUTTON_CANCEL_TIME, BUTTON_SEE_TIMES]) {
      expect(b.length).toBeLessThanOrEqual(20);
    }
  });
  it('bookText fills the day and time from the slot (code, never the model)', () => {
    expect(bookText('on {day} at {time}', '202612251530')).toBe('on Fri 25 Dec at 3:30 PM');
  });
});

// ── payloads ─────────────────────────────────────────────────────────────────────────────────────

describe('M063 payloads (spec 5.1)', () => {
  it('pk / at round trip (55 characters), times / unbook round trip', () => {
    const pk = bookPayload('pk', '202612251100', THREAD);
    const at = bookPayload('at', '202612251100', THREAD);
    expect(pk).toBe(`wa1:pk202612251100:${THREAD}`);
    expect(pk).toHaveLength(55);
    expect(at).toHaveLength(55);
    expect(parseButtonPayload(pk)).toEqual({ choice: 'pick', threadId: THREAD, slot: '202612251100' });
    expect(parseButtonPayload(at)).toEqual({ choice: 'at', threadId: THREAD, slot: '202612251100' });
    expect(parseButtonPayload(buttonPayload('times', THREAD))).toEqual({ choice: 'times', threadId: THREAD });
    expect(parseButtonPayload(buttonPayload('unbook', THREAD))).toEqual({ choice: 'unbook', threadId: THREAD });
  });
  it('bad dates, minutes, threads and shapes are refused', () => {
    for (const bad of [
      `wa1:pk202612251110:${THREAD}`, // minute not a quarter
      `wa1:at202602301100:${THREAD}`, // 30 Feb
      `wa1:at202612252400:${THREAD}`,
      `wa1:at202613011100:${THREAD}`,
      `wa1:pk20261225110:${THREAD}`,
      `wa1:pk2026122511000:${THREAD}`,
      'wa1:pk202612251100:not-a-thread-not-a-thread-not-a-thre',
      `wa1:pick:${THREAD}`, // a choice without a slot
      `wa1:at:${THREAD}`,
      `wa1:xx202612251100:${THREAD}`,
      `wa1:PK202612251100:${THREAD}`,
    ]) {
      expect(parseButtonPayload(bad), bad).toBeNull();
    }
  });
  it("today's payloads are unchanged", () => {
    for (const choice of ['yes', 'no', 'tomorrow', 'stop', 'later', 'keep', 'now'] as const) {
      expect(buttonPayload(choice, THREAD)).toBe(`wa1:${choice}:${THREAD}`);
      expect(parseButtonPayload(`wa1:${choice}:${THREAD}`)).toEqual({ choice, threadId: THREAD });
    }
    expect(parseButtonPayload(`wa1:maybe:${THREAD}`)).toBeNull();
    expect(parseButtonPayload(null)).toBeNull();
    expect(parseButtonPayload(`wa1:yes:${THREAD}${'x'.repeat(70)}`)).toBeNull();
  });
});

// ── render ───────────────────────────────────────────────────────────────────────────────────────

const ASK = 'Shall I call you on Fri 25 Dec at 11 AM? Please tap Yes, call then, or Other times to pick another time.';
const BOOKED = [{ label: 'Change time', choice: 'times' }, { label: 'Cancel this time', choice: 'unbook' }];

describe('M063 render (spec 5.2)', () => {
  it('every button code renders the exact text and buttons', () => {
    expect(renderReply('bkask_202612251100', null)).toEqual({
      kind: 'buttons', body: ASK, buttons: [{ label: 'Yes, call then', choice: 'at', slot: '202612251100' }, { label: 'Other times', choice: 'times' }],
    });
    expect(renderReply('bkok_202612251530', null)).toEqual({
      kind: 'buttons', body: "Done. I'll call you on Fri 25 Dec, around 3:30 PM. To move it, tap Change time.", buttons: BOOKED,
    });
    expect(renderReply('bkmoved_202612261200', null)).toEqual({
      kind: 'buttons', body: "Done. I've moved your call to Sat 26 Dec, around 12 PM. To move it again, tap Change time.", buttons: BOOKED,
    });
    expect(renderReply('bkhave_202612272045', null)).toEqual({
      kind: 'buttons', body: 'Your call is booked for Sun 27 Dec, around 8:45 PM. To move it, tap Change time.', buttons: BOOKED,
    });
    expect(renderReply('bktaken_202612251107', null)).toEqual({
      kind: 'text', body: "You already have a call booked for Fri 25 Dec, around 11:07 AM. I can't change it here. Our hiring team will see your message.",
    });
    expect(renderReply('bkcancelled', null)).toEqual({
      kind: 'buttons',
      body: "Done, I've cancelled that time. I'll call you tomorrow instead, between 9 AM and 9 PM. To pick a time yourself, tap Other times.",
      buttons: [{ label: 'Other times', choice: 'times' }, { label: "Don't call me", choice: 'stop' }],
    });
    expect(renderReply('bknone', 'hr@example.invalid')).toEqual({ kind: 'text', body: REPLY_BOOK_NONE });
  });

  it('the five list codes: body, button, one section per day, rows in time order', () => {
    const bodies: Record<string, string> = {
      bklist: 'Which time suits you? Tap See times to pick one, or type a time, for example: tomorrow 11 am.',
      bklistx: "Sorry, I can't book that time. Tap See times to pick another time.",
      bklistg: 'Sorry, that time is no longer free. Tap See times to pick another time.',
      bklisth: 'I can call only between 9 AM and 9 PM. Tap See times to pick a time.',
      bklistf: 'I can book a call only for today or the next 3 days. Tap See times to pick a time.',
    };
    for (const [prefix, body] of Object.entries(bodies)) {
      // bits 4..7 = today 15:30, 17:00, 18:30, 20:00; bits 8, 9 = tomorrow 09:30, 11:00
      expect(renderReply(`${prefix}_20261224_000003f0`, null)).toEqual({
        kind: 'list',
        body,
        button: 'See times',
        sections: [
          {
            title: 'Thu 24 Dec',
            rows: [
              { slot: '202612241530', title: '3:30 PM' },
              { slot: '202612241700', title: '5 PM' },
              { slot: '202612241830', title: '6:30 PM' },
              { slot: '202612242000', title: '8 PM' },
            ],
          },
          { title: 'Fri 25 Dec', rows: [{ slot: '202612250930', title: '9:30 AM' }, { slot: '202612251100', title: '11 AM' }] },
        ],
      });
    }
  });

  it('bad codes render nothing (the sender fails the row unknown_code)', () => {
    for (const bad of [
      'bkask_202612251110', 'bkask_202602301100', 'bkask_', 'bkok_2026122511', 'bkhave_x', 'bktaken_202612322359',
      'bklist_20261224_00000000', 'bklist_20261224_000007ff', 'bklist_20261324_00000003', 'bklistz_20261224_00000003',
      'bklist_20261224_0000003', 'bklist_20261224', 'bknone_x', 'bkcancelled_', 'bk', 'bkmoved',
    ]) {
      expect(renderReply(bad, null), bad).toBeNull();
    }
  });

  it('panelText of a list lists the times offered; of an ask, the body', () => {
    expect(panelText('reply', 'bklist_20261224_00000300', null, 'Asha', 'Sales', null)).toBe(
      'Which time suits you? Tap See times to pick one, or type a time, for example: tomorrow 11 am. Times offered: Fri 25 Dec 9:30 AM, Fri 25 Dec 11 AM',
    );
    expect(panelText('reply', 'bkask_202612251100', null, 'Asha', 'Sales', null)).toBe(ASK);
    expect(panelText('reply', 'bkask_bad', null, 'Asha', 'Sales', null)).toBe('');
  });

  it("today's codes render as before (no bk code collides)", () => {
    expect(renderReply('tap_booked', null)).toEqual({ kind: 'text', body: "You already have a call booked with me. I'll call you then." });
    expect(renderReply('confirm_stop', null)).toEqual({ kind: 'buttons', body: confirmationFor('stop').body, buttons: confirmationFor('stop').buttons });
    expect(renderReply('no_such_code', null)).toBeNull();
  });
});

// ── Meta bodies ──────────────────────────────────────────────────────────────────────────────────

type ListBody = {
  type: string;
  interactive: { type: string; header?: unknown; footer?: unknown; body: { text: string }; action: { button: string; sections: { title: string; rows: Record<string, unknown>[] }[] } };
};

describe('M063 Meta request bodies (spec 5.3)', () => {
  it('the list body has exactly the contract shape', () => {
    const r = renderReply('bklist_20261224_00000200', null)!;
    expect(buildReplyBody(DIGITS, THREAD, r)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: DIGITS,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: 'Which time suits you? Tap See times to pick one, or type a time, for example: tomorrow 11 am.' },
        action: {
          button: 'See times',
          sections: [{ title: 'Fri 25 Dec', rows: [{ id: `wa1:pk202612251100:${THREAD}`, title: '11 AM' }] }],
        },
      },
    });
  });

  it("every list a code can make stays within Meta's list limits", () => {
    // Every 10-bit window of the 32 bits (the SQL offers the first 10 bookable slots in time order).
    const masks: number[] = [];
    for (let start = 0; start <= 22; start += 1) masks.push(((2 ** 10 - 1) * 2 ** start) >>> 0);
    masks.push(0x01010101, 0x80000001, 0x000000ff, 0xff000000);
    for (const reason of ['', 'x', 'g', 'h', 'f']) {
      for (const mask of masks) {
        const code = `bklist${reason}_20261231_${mask.toString(16).padStart(8, '0')}`;
        const r = renderReply(code, null);
        expect(r, code).not.toBeNull();
        const body = buildReplyBody(DIGITS, THREAD, r!) as ListBody;
        const { action } = body.interactive;
        expect(body.interactive.header).toBeUndefined();
        expect(body.interactive.footer).toBeUndefined();
        expect(body.interactive.body.text.length).toBeLessThanOrEqual(1024);
        expect(action.button.length).toBeLessThanOrEqual(20);
        expect(action.sections.length).toBeGreaterThanOrEqual(1);
        expect(action.sections.length).toBeLessThanOrEqual(10);
        const rows = action.sections.flatMap((s) => s.rows);
        expect(rows.length).toBeGreaterThanOrEqual(1);
        expect(rows.length).toBeLessThanOrEqual(10);
        expect(new Set(rows.map((x) => x.id)).size).toBe(rows.length);
        for (const s of action.sections) expect(s.title.length).toBeLessThanOrEqual(24);
        for (const row of rows) {
          expect(Object.keys(row).sort()).toEqual(['id', 'title']); // no description
          expect(String(row.title).length).toBeLessThanOrEqual(24);
          expect(String(row.id).length).toBeLessThanOrEqual(200);
          expect(parseButtonPayload(row.id)).toMatchObject({ choice: 'pick', threadId: THREAD });
        }
      }
    }
  });

  it('reply buttons: at most 3, titles within 20, ids within 256; Yes, call then carries its slot', () => {
    for (const code of ['bkask_202612251100', 'bkok_202612251100', 'bkmoved_202612251100', 'bkhave_202612251100', 'bkcancelled']) {
      const body = buildReplyBody(DIGITS, THREAD, renderReply(code, null)!) as { interactive: { action: { buttons: { reply: { id: string; title: string } }[] } } };
      const buttons = body.interactive.action.buttons;
      expect(buttons.length).toBeLessThanOrEqual(3);
      for (const b of buttons) {
        expect(b.reply.title.length).toBeLessThanOrEqual(20);
        expect(b.reply.id.length).toBeLessThanOrEqual(256);
        expect(parseButtonPayload(b.reply.id)).not.toBeNull();
      }
    }
    const ask = buildReplyBody(DIGITS, THREAD, renderReply('bkask_202612251100', null)!) as { interactive: { action: { buttons: { reply: { id: string } }[] } } };
    expect(ask.interactive.action.buttons.map((b) => b.reply.id)).toEqual([`wa1:at202612251100:${THREAD}`, `wa1:times:${THREAD}`]);
    const cancelled = buildReplyBody(DIGITS, THREAD, renderReply('bkcancelled', null)!) as { interactive: { action: { buttons: { reply: { id: string; title: string } }[] } } };
    expect(cancelled.interactive.action.buttons.map((b) => [b.reply.id, b.reply.title])).toEqual([
      [`wa1:times:${THREAD}`, BUTTON_OTHER_TIMES], [`wa1:stop:${THREAD}`, BUTTON_DONT_CALL_ME],
    ]);
  });

  it("a button without a slot builds today's body byte for byte (parity)", () => {
    const today = (reply: OutgoingReply) => JSON.stringify(buildReplyBody(DIGITS, THREAD, reply));
    const confirm = confirmationFor('yes');
    expect(today({ kind: 'buttons', body: confirm.body, buttons: confirm.buttons })).toBe(JSON.stringify({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: DIGITS, type: 'interactive',
      interactive: { type: 'button', body: { text: confirm.body }, action: { buttons: confirm.buttons.map((b) => ({ type: 'reply', reply: { id: `wa1:${b.choice}:${THREAD}`, title: b.label } })) } },
    }));
    // An `at` button that lost its slot falls back to today's payload shape (never a booking payload).
    expect(today({ kind: 'buttons', body: 'x', buttons: [{ label: BUTTON_BOOK_YES, choice: 'at' }] })).toContain(`"id":"wa1:at:${THREAD}"`);
    expect(today({ kind: 'text', body: 'Hello' })).toBe(JSON.stringify({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: DIGITS, type: 'text', text: { preview_url: false, body: 'Hello' },
    }));
  });
});

// ── inbound ──────────────────────────────────────────────────────────────────────────────────────

const msgBody = (message: Record<string, unknown>, id = 'wamid.in.1') =>
  metaInboundBody(PHONE_ID, DIGITS, { id, timestamp: '1766565600', ...message });
const text = (body: string, id?: string) => msgBody({ type: 'text', text: { body } }, id);
const listReply = (rowId: string, title: string) =>
  msgBody({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: rowId, title, description: '' } } });
const buttonReply = (id: string, title: string) =>
  msgBody({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title } } });

/** Text, button and media bodies of today's traffic: without the book option every item is today's. */
const CORPUS: Record<string, unknown>[] = [
  text('5 pm'), text('tomorrow 11 am'), text('yes'), text('Yes, call me'), text('call me now'), text('STOP'),
  text('kal subah 11 baje'), text('what is the salary?'), text('not interested'), text('call me tomorrow'),
  buttonReply(`wa1:yes:${THREAD}`, 'Yes, call me'), buttonReply(`wa1:now:${THREAD}`, 'Call me now'),
  msgBody({ type: 'button', button: { payload: `wa1:tomorrow:${THREAD}`, text: 'Call me tomorrow' } }),
  msgBody({ type: 'button', button: { payload: 'something-else', text: 'Old' } }),
  msgBody({ type: 'image', image: { id: 'm1' } }), msgBody({ type: 'audio', audio: { id: 'm2' } }),
  msgBody({ type: 'reaction', reaction: { emoji: 'x' } }), msgBody({ type: 'unsupported' }),
  msgBody({ type: 'interactive', interactive: { type: 'nfm_reply' } }),
];

describe('M063 inbound (spec 5.1)', () => {
  it('a list_reply is read like a reply button: choice pick + book_slot + thread + label', () => {
    const [item] = parseWebhook(listReply(`wa1:pk202612251100:${THREAD}`, '11 AM'), PHONE_ID).messages;
    expect(item).toMatchObject({ kind: 'button', choice: 'pick', book_slot: '202612251100', thread_hint: THREAD, label: '11 AM' });
    const [foreign] = parseWebhook(listReply('not-ours', 'x'.repeat(80)), PHONE_ID).messages;
    expect(foreign).toMatchObject({ kind: 'button', label: '' });
    expect(foreign).not.toHaveProperty('choice');
  });

  it('Yes, call then / Other times / Cancel this time buttons', () => {
    expect(parseWebhook(buttonReply(`wa1:at202612251100:${THREAD}`, BUTTON_BOOK_YES), PHONE_ID).messages[0])
      .toMatchObject({ kind: 'button', choice: 'at', book_slot: '202612251100', thread_hint: THREAD, label: BUTTON_BOOK_YES });
    expect(parseWebhook(buttonReply(`wa1:times:${THREAD}`, BUTTON_OTHER_TIMES), PHONE_ID).messages[0])
      .toEqual(expect.objectContaining({ kind: 'button', choice: 'times', thread_hint: THREAD }));
    const unbook = parseWebhook(buttonReply(`wa1:unbook:${THREAD}`, BUTTON_CANCEL_TIME), PHONE_ID).messages[0]!;
    expect(unbook).toMatchObject({ kind: 'button', choice: 'unbook', thread_hint: THREAD });
    expect(unbook).not.toHaveProperty('book_slot');
  });

  it('parity: without the book option (absent or null) the corpus parses exactly as today', () => {
    for (const body of CORPUS) {
      const a = parseWebhook(body, PHONE_ID);
      const b = parseWebhook(body, PHONE_ID, null);
      expect(JSON.stringify(b)).toBe(JSON.stringify(a));
      for (const m of a.messages) {
        expect(m).not.toHaveProperty('book');
        expect(m).not.toHaveProperty('book_xpp');
      }
    }
  });

  it('with the option: book only on a readable other / yes text without tap; book_xpp only when held', () => {
    const opt = { nowIso: NOW, excludePhoneParsing: false };
    expect(parseWebhook(text('5 pm'), PHONE_ID, opt).messages[0]).toMatchObject({ kind: 'text', book: { kind: 'at', slot: '202612241700' } });
    expect(parseWebhook(text('tomorrow 11 am'), PHONE_ID, opt).messages[0]!.book).toEqual({ kind: 'at', slot: '202612251100' });
    expect(parseWebhook(text('10 pm'), PHONE_ID, opt).messages[0]!.book).toEqual({ kind: 'refused', why: 'out_of_hours' });
    expect(parseWebhook(text('monday 11 am'), PHONE_ID, opt).messages[0]!.book).toEqual({ kind: 'refused', why: 'too_far' });
    expect(parseWebhook(text('today 1 pm'), PHONE_ID, opt).messages[0]!.book).toEqual({ kind: 'refused', why: 'past' });
    // Not read (none), not a text of class other / yes, or a tap phrase: no book field, item as today.
    for (const body of [text('call me after 2 days'), text('STOP'), text('call me now'), text('not interested'), buttonReply(`wa1:yes:${THREAD}`, 'Yes')]) {
      expect(JSON.stringify(parseWebhook(body, PHONE_ID, opt))).toBe(JSON.stringify(parseWebhook(body, PHONE_ID)));
    }
    const held = { nowIso: NOW, excludePhoneParsing: true };
    for (const body of CORPUS) {
      for (const m of parseWebhook(body, PHONE_ID, held).messages) expect(m.book_xpp).toBe(true);
    }
  });
});

// ── webhook route ────────────────────────────────────────────────────────────────────────────────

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
    recordInbound: rec('recordInbound', { status: 'ok', actions: {} } as Json),
    chatClaim: rec('chatClaim', { status: 'ok', items: [] as ClaimedChat[] }),
    chatSettle: rec('chatSettle', { status: 'ok', sent: 'chat' } as Json),
    reconcile: rec('reconcile', { status: 'ok' } as Json),
    overview: rec('overview', { status: 'ok' } as Json),
    setSwitch: rec('setSwitch', { status: 'ok' } as Json),
    candidateView: rec('candidateView', { first_name: 'Asha', threads: [] } as Json),
    ...over,
  };
  return Object.assign(base, { calls });
}

const post = (env: NodeJS.ProcessEnv, store: WhatsappStore, body: unknown, wakeSender: () => void = () => {}) => {
  const app = express();
  app.use('/wa', createWhatsappWebhookRouter({
    config: () => loadWhatsappConfig(env), store: () => store, clock: () => new Date(NOW), wakeSender, wakeChat: () => {}, wakeDue: () => {},
  }));
  const raw = JSON.stringify(body);
  return request(app).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
};
const sentItems = (store: { calls: [string, unknown[]][] }) =>
  store.calls.filter((c) => c[0] === 'recordInbound').flatMap((c) => c[1][0] as Record<string, unknown>[]);

describe('M063 webhook (spec 5.1)', () => {
  it('env off: a typed time goes on as today (no book field); one recordInbound with the route clock', async () => {
    const store = fakeStore();
    expect((await post(LIVE_ENV, store, text('5 pm'))).status).toBe(200);
    const [item] = sentItems(store);
    expect(item).not.toHaveProperty('book');
    expect(item).not.toHaveProperty('book_xpp');
    expect(store.calls.find((c) => c[0] === 'recordInbound')![1][2]).toBe(NOW);
  });

  it('env on: the strict reader runs with the route clock (the same instant as p_now)', async () => {
    const store = fakeStore();
    await post(BOOK_ENV, store, text('5 pm'));
    const [item] = sentItems(store);
    expect(item!.book).toEqual({ kind: 'at', slot: '202612241700' });
    expect(store.calls.find((c) => c[0] === 'recordInbound')![1][2]).toBe(NOW);
  });

  it('X2: a Yes, call then tap with booking off is parsed as choice at and sent to SQL as is (SQL answers bknone)', async () => {
    const store = fakeStore({
      recordInbound: async (...a) => {
        store.calls.push(['recordInbound', a]);
        return { status: 'ok', actions: { book_off: 1 } };
      },
    });
    let woke = 0;
    const r = await post(LIVE_ENV, store, buttonReply(`wa1:at202612251100:${THREAD}`, BUTTON_BOOK_YES), () => { woke += 1; });
    expect(r.status).toBe(200);
    const [item] = sentItems(store);
    expect(item).toMatchObject({ kind: 'button', choice: 'at', book_slot: '202612251100', thread_hint: THREAD });
    // Never a yes, never a tap from the TS side: the choice is not rewritten.
    expect(item!.choice).not.toBe('yes');
    expect(item).not.toHaveProperty('tap');
    // Nothing is sent from the webhook itself; the sender is woken for the queued reply only.
    expect(store.calls.map((c) => c[0])).toEqual(['recordInbound']);
    expect(woke).toBe(1);
  });
});

// ── store calls ──────────────────────────────────────────────────────────────────────────────────

function rpcClient(answers: Record<string, { data?: unknown; error?: unknown }>) {
  const calls: [string, unknown][] = [];
  const client = {
    rpc: async (fn: string, args: unknown) => {
      calls.push([fn, args]);
      const a = answers[fn] ?? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
      return { data: a.data ?? null, error: a.error ?? null };
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

describe('M063 store methods (spec 3.9)', () => {
  it('bookStatus: whatsapp_book_status; null on not_deployed, an error or a bad shape', async () => {
    const ok = rpcClient({ whatsapp_book_status: { data: { status: 'ok', offerable: true, booked: true, slot: '202612251100' } } });
    expect(await createSupabaseWhatsappStore(ok.client).bookStatus!(THREAD, NOW)).toEqual({ offerable: true, booked: true, slot: '202612251100' });
    expect(ok.calls).toEqual([['whatsapp_book_status', { p_thread_id: THREAD, p_now: NOW }]]);
    expect(await createSupabaseWhatsappStore(rpcClient({}).client).bookStatus!(THREAD, NOW)).toBeNull();
    const failed = rpcClient({ whatsapp_book_status: { error: { code: 'XX000', message: 'boom' } } });
    expect(await createSupabaseWhatsappStore(failed.client).bookStatus!(THREAD, NOW)).toBeNull();
    expect(bookStatusOf({ status: 'not_found' })).toBeNull();
    expect(bookStatusOf({ status: 'ok', offerable: 'yes', booked: false })).toBeNull();
    expect(bookStatusOf({ status: 'ok', offerable: false, booked: false, slot: 'x' })).toEqual({ offerable: false, booked: false, slot: null });
  });

  it('chatSettleBook: whatsapp_chat_settle_book with the contract arguments', async () => {
    const r = rpcClient({ whatsapp_chat_settle_book: { data: { status: 'ok', action: 'book_ask_ok' } } });
    const j = await createSupabaseWhatsappStore(r.client).chatSettleBook!(THREAD, NOW, 'at', '202612251100', true, NOW);
    expect(j).toEqual({ status: 'ok', action: 'book_ask_ok' });
    expect(r.calls).toEqual([['whatsapp_chat_settle_book', {
      p_thread_id: THREAD, p_claimed_at: NOW, p_kind: 'at', p_arg: '202612251100', p_exclude_phone_parsing: true, p_now: NOW,
    }]]);
    expect(await createSupabaseWhatsappStore(rpcClient({}).client).chatSettleBook!(THREAD, NOW, 'none', null, false, NOW)).toEqual({ status: 'not_deployed' });
  });

  it('staff: bookSwitchState and setBookSwitch', async () => {
    const r = rpcClient({
      whatsapp_book_switch_state: { data: { status: 'ok', book_on: false, version: 7 } },
      set_whatsapp_book_switch: { data: { status: 'ok', version: 8 } },
    });
    const s = createSupabaseWhatsappStaffStore(r.client);
    expect(await s.bookSwitchState!()).toEqual({ status: 'ok', book_on: false, version: 7 });
    expect(await s.setBookSwitch!(true, 7, 'actor-1', NOW)).toEqual({ status: 'ok', version: 8 });
    expect(r.calls).toEqual([
      ['whatsapp_book_switch_state', {}],
      ['set_whatsapp_book_switch', { p_on: true, p_expected_version: 7, p_actor: 'actor-1', p_now: NOW }],
    ]);
    expect(await createSupabaseWhatsappStaffStore(rpcClient({}).client).bookSwitchState!()).toEqual({ status: 'not_deployed' });
  });
});
