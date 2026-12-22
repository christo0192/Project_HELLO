/**
 * M053 "Call me now" end to end on the API side: the real webhook (signature, parse), the real sender,
 * the real client, the real process wake bus, and a fake Meta server on 127.0.0.1 (the pattern of
 * whatsapp-e2e.test.ts). The database is a DOUBLE of migration 0230's contract (design 2.3 / 2.6 / 2.7
 * as amended by rulings.md): it answers what those SQL functions answer, so this proves the TypeScript
 * path, not the SQL (the SQL has its own asserts in app/supabase/tests/whatsapp_tap_assert.sql).
 *
 * Walk: the warm notice goes with the tap template; the candidate taps Call me now; the database
 * double stamps it; the due pass is woken; "Calling you now" goes out; the call is missed and the
 * follow-up goes with the one button; a typed "abhi call karo" does the same as the button. Then the
 * off cases: switch off, template unset, env unset: every request body sent to Meta is byte for byte
 * the body of today's code path (the run with no tap setting at all).
 */
import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWhatsappClient, type FetchLike } from '../integrations/whatsapp/client.js';
import { loadWhatsappConfig } from '../integrations/whatsapp/config.js';
import { runSenderTick } from '../integrations/whatsapp/sender.js';
import type { ClaimedChat, ClaimedMessage, InboundItem, Json, WhatsappStore } from '../integrations/whatsapp/store.js';
import { BUTTON_CALL_ME_NOW, REPLY_FALLBACK, REPLY_TAP_CALLING, REPLY_TAP_MISSED, REPLY_YES_IN_HOURS } from '../integrations/whatsapp/texts.js';
import { registerWake, resetWakeBusForTests } from '../lib/wake-bus.js';
import { createWhatsappWebhookRouter } from '../routes/whatsapp-webhook.js';
import { metaInboundBody, signMetaWebhook, startFakeMetaServer, type FakeMetaServer } from './support/fake-meta-whatsapp.js';

const SECRET = 'app-secret-invented-tap';
const PHONE_ID = '1234500053';
const WARM = { thread: '53000000-0000-4000-8000-0000000000a1', digits: '919999253001', name: 'Asha Invented', job: 'Inside Sales Associate' };
const COLD = { thread: '53000000-0000-4000-8000-0000000000a2', digits: '919999253002', name: 'Ravi Invented', job: 'Sales Development Representative' };
const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

type Row = ClaimedMessage & { status: 'queued' | 'sending' | 'sent' | 'failed' | 'unknown'; variant: 'tap' | null };

/**
 * The database double: the answers 0230 gives, in its shapes. `tapOn` is whatsapp_control.tap_on.
 * Inbound mapping = the 0230 `map` hunk: an item with `tap` and choice yes / class yes|other on a
 * Christy thread is the tap action while the switch is on; the press stamps it and queues tap_calling.
 * Off: today's answers (a warm yes is an ack; a typed other gets the fallback; a cold yes, yes_in_hours).
 */
function databaseDouble(tapOn: boolean) {
  const threads = [
    { ...WARM, lane: 'warm' as const },
    { ...COLD, lane: 'cold' as const },
  ];
  const rows: Row[] = [];
  const inbound: InboundItem[] = [];
  const calls: string[] = [];
  const stamped = new Set<string>();
  const missed = new Set<string>();
  let n = 0;
  const queue = (threadId: string, purpose: Row['purpose'], replyCode: string | null) => {
    const t = threads.find((x) => x.thread === threadId)!;
    n += 1;
    rows.push({
      message_id: `53000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      thread_id: t.thread,
      purpose,
      lane: t.lane,
      reply_code: replyCode,
      phone_e164: `+${t.digits}`,
      name: t.name,
      job_title: t.job,
      text: null,
      status: 'queued',
      variant: null,
    });
  };
  const threadOf = (item: InboundItem) =>
    threads.find((t) => t.thread === item.thread_hint) ?? threads.find((t) => sha(`+${t.digits}`) === item.from_sha);

  const store: WhatsappStore = {
    heartbeat: async () => ({ status: 'ok' }),
    plan: async () => ({ status: 'ok' }),
    async claim(_now, limit) {
      calls.push('claim');
      const items = rows.filter((r) => r.status === 'queued').slice(0, limit);
      for (const r of items) r.status = 'sending';
      return { status: 'ok', items: items.map(({ status: _s, variant: _v, ...m }) => m) };
    },
    async settle(id, outcome) {
      const r = rows.find((x) => x.message_id === id);
      if (r) r.status = outcome;
      return { status: 'ok' };
    },
    applyStatuses: async () => ({ status: 'ok' }),
    async recordInbound(items) {
      calls.push('recordInbound');
      const actions: Record<string, number> = {};
      const bump = (k: string) => { actions[k] = (actions[k] ?? 0) + 1; };
      for (const item of items) {
        inbound.push(item);
        const t = threadOf(item);
        if (!t) { bump('unknown'); continue; }
        const action = item.kind === 'button' ? item.choice : item.class;
        if (item.tap === true && (action === 'yes' || action === 'other') && tapOn) {
          // whatsapp_tap_apply -> whatsapp_tap_press: in hours, dialable -> stamped, reply tap_calling.
          stamped.add(t.thread);
          queue(t.thread, 'reply', 'tap_calling');
          bump('tap_stamped');
        } else if (action === 'yes') {
          if (t.lane === 'cold') { queue(t.thread, 'reply', 'yes_in_hours'); bump('yes'); } else bump('ack');
        } else {
          queue(t.thread, 'reply', 'fallback');
          bump('other');
        }
      }
      return { status: 'ok', actions };
    },
    chatClaim: async () => ({ status: 'ok', items: [] as ClaimedChat[] }),
    chatSettle: async () => ({ status: 'ok' } as Json),
    reconcile: async () => ({ status: 'ok' }),
    overview: async () => ({ status: 'ok' }),
    setSwitch: async () => ({ status: 'ok' }),
    candidateView: async () => ({ first_name: null, threads: [] }),
    async tapChoose(messageId, templateReady) {
      calls.push('tapChoose');
      const r = rows.find((x) => x.message_id === messageId);
      if (!r || r.status !== 'sending' || r.purpose !== 'warm_notice') return 'not_found';
      if (r.variant === 'tap') return 'tap';
      if (templateReady && tapOn) { r.variant = 'tap'; return 'tap'; }
      return 'plain';
    },
    async tapFollowups() {
      calls.push('tapFollowups');
      let m = 0;
      for (const thread of missed) {
        if (!stamped.has(thread)) continue;
        // whatsapp_tap_followups: an unanswered attempt after the tap -> tap_missed, once.
        queue(thread, 'reply', 'tap_missed');
        stamped.delete(thread);
        m += 1;
      }
      missed.clear();
      return { status: 'ok', missed: m, lapsed: 0, reached: 0 };
    },
  };
  return {
    store,
    rows,
    inbound,
    calls,
    queue,
    /** The call after the tap was not answered (an attempt fixture). */
    miss: (thread: string) => missed.add(thread),
  };
}

const LIVE = {
  WHATSAPP_ENABLED: 'true',
  WHATSAPP_ACCESS_TOKEN: 'token-invented-tap',
  WHATSAPP_PHONE_NUMBER_ID: PHONE_ID,
  WHATSAPP_APP_SECRET: SECRET,
  WHATSAPP_VERIFY_TOKEN: 'verify-token-invented-tap',
};

describe('WhatsApp Call me now end to end (database double + fake Meta + real wake bus)', () => {
  let meta: FakeMetaServer;
  let base: NodeJS.ProcessEnv;
  let tapEnv: NodeJS.ProcessEnv;
  const now = new Date('2026-12-22T05:00:00Z'); // 10:30 IST, inside calling hours

  /** Every raw request body the client sends to Meta, exactly as written on the wire. */
  const wire: string[] = [];
  const recordingFetch: FetchLike = (url, init) => {
    wire.push(init.body);
    return (globalThis.fetch as unknown as FetchLike)(url, init);
  };
  const tick = (store: WhatsappStore, env: NodeJS.ProcessEnv) =>
    runSenderTick({
      store,
      client: createWhatsappClient(loadWhatsappConfig(env), { fetch: recordingFetch }),
      config: () => loadWhatsappConfig(env),
      firstMessagesActive: () => true,
      clock: () => now,
    });
  const post = (store: WhatsappStore, env: NodeJS.ProcessEnv, from: string, message: Record<string, unknown>) => {
    const app = express();
    // No wakeDue: the webhook uses the real process wake bus.
    app.use('/wa', createWhatsappWebhookRouter({ config: () => loadWhatsappConfig(env), store: () => store, clock: () => now }));
    const raw = JSON.stringify(metaInboundBody(PHONE_ID, from, { id: `wamid.in.${Math.random()}`, timestamp: String(Math.floor(now.getTime() / 1000)), ...message }));
    return request(app).post('/wa/webhook').set('content-type', 'application/json').set('x-hub-signature-256', signMetaWebhook(raw, SECRET)).send(raw);
  };

  let woken = 0;
  beforeAll(async () => {
    meta = await startFakeMetaServer();
    base = { ...LIVE, WHATSAPP_BASE_URL: meta.baseUrl } as NodeJS.ProcessEnv;
    tapEnv = { ...base, WHATSAPP_TAP_ENABLED: 'true', WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1' } as NodeJS.ProcessEnv;
  });
  afterAll(async () => {
    await meta?.close();
  });
  beforeEach(() => {
    vi.stubEnv('LOOP_WAKE_MODE', 'on');
    vi.stubEnv('PHONE_WAKE_MODE', 'on');
    resetWakeBusForTests();
    woken = 0;
    registerWake('phone:due', () => { woken += 1; });
    wire.length = 0;
    meta.requests.length = 0;
  });
  afterEach(() => {
    resetWakeBusForTests();
    vi.unstubAllEnvs();
  });

  it('the warm notice goes with the tap template; Call me now is stamped, wakes the due pass and "Calling you now" goes out', async () => {
    const db = databaseDouble(true);
    db.queue(WARM.thread, 'warm_notice', null);
    const first = await tick(db.store, tapEnv);
    expect(first).toMatchObject({ claimed: 1, sent: 1, failed: 0 });
    const tpl = meta.requests[0]!.body.template as { name: string; components: { type: string; index?: string; parameters: { payload?: string }[] }[] };
    expect(meta.requests[0]!.body.to).toBe(WARM.digits);
    expect(tpl.name).toBe('christy_warm_tap_v1');
    expect(tpl.components.filter((c) => c.type === 'button').map((c) => [c.index, c.parameters[0]!.payload])).toEqual([
      ['0', `wa1:now:${WARM.thread}`], ['1', `wa1:tomorrow:${WARM.thread}`], ['2', `wa1:stop:${WARM.thread}`],
    ]);
    expect(db.rows[0]!.variant).toBe('tap');

    // The candidate taps the template's first quick reply (Meta sends a `button` message with our payload).
    const res = await post(db.store, tapEnv, WARM.digits, {
      type: 'button', button: { payload: tpl.components[1]!.parameters[0]!.payload, text: BUTTON_CALL_ME_NOW }, context: { id: meta.ids[0] },
    });
    expect(res.status).toBe(200);
    expect(db.inbound.at(-1)).toMatchObject({ kind: 'button', choice: 'yes', tap: true, thread_hint: WARM.thread, from_sha: sha(`+${WARM.digits}`) });
    expect(db.inbound.at(-1)).not.toHaveProperty('text');
    expect(woken).toBe(1);

    const second = await tick(db.store, tapEnv);
    expect(second.sent).toBe(1);
    expect(meta.requests.at(-1)!.body).toEqual({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: WARM.digits, type: 'text', text: { preview_url: false, body: REPLY_TAP_CALLING },
    });
  });

  it('a missed call after the tap: the follow-up goes the same tick, interactive, with the one Call me now button', async () => {
    const db = databaseDouble(true);
    await post(db.store, tapEnv, WARM.digits, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `wa1:now:${WARM.thread}`, title: BUTTON_CALL_ME_NOW } } });
    expect(woken).toBe(1);
    await tick(db.store, tapEnv); // tap_calling
    db.miss(WARM.thread);
    meta.requests.length = 0;
    const r = await tick(db.store, tapEnv);
    expect(r.sent).toBe(1);
    expect(db.calls.lastIndexOf('tapFollowups')).toBeLessThan(db.calls.lastIndexOf('claim'));
    expect(meta.requests).toHaveLength(1);
    expect(meta.requests[0]!.body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: WARM.digits,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: REPLY_TAP_MISSED },
        action: { buttons: [{ type: 'reply', reply: { id: `wa1:now:${WARM.thread}`, title: 'Call me now' } }] },
      },
    });
    // Tapping the follow-up's button is a tap again: stamped, woken.
    resetWakeBusForTests();
    registerWake('phone:due', () => { woken += 1; });
    const again = await post(db.store, tapEnv, WARM.digits, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `wa1:now:${WARM.thread}`, title: BUTTON_CALL_ME_NOW } } });
    expect(again.status).toBe(200);
    expect(woken).toBe(2);
  });

  it('a typed "abhi call karo" does what the button does (cold thread after a Yes too)', async () => {
    const db = databaseDouble(true);
    const res = await post(db.store, tapEnv, COLD.digits, { type: 'text', text: { body: 'abhi call karo' } });
    expect(res.status).toBe(200);
    expect(db.inbound.at(-1)).toMatchObject({ kind: 'text', class: 'other', tap: true, text: 'abhi call karo', from_sha: sha(`+${COLD.digits}`) });
    expect(woken).toBe(1);
    await tick(db.store, tapEnv);
    expect(meta.requests.at(-1)!.body).toMatchObject({ to: COLD.digits, type: 'text', text: { body: REPLY_TAP_CALLING } });

    // A message that is not a now request wakes nothing and is today's path.
    resetWakeBusForTests();
    registerWake('phone:due', () => { woken += 1; });
    await post(db.store, tapEnv, COLD.digits, { type: 'text', text: { body: 'abhi nahi, kal' } });
    expect(db.inbound.at(-1)).not.toHaveProperty('tap');
    expect(woken).toBe(1);
  });

  it('switch off: the now button is today\'s answer (warm ack, cold yes), no wake, no tap reply', async () => {
    const db = databaseDouble(false);
    await post(db.store, tapEnv, WARM.digits, { type: 'button', button: { payload: `wa1:now:${WARM.thread}`, text: BUTTON_CALL_ME_NOW } });
    await post(db.store, tapEnv, COLD.digits, { type: 'button', button: { payload: `wa1:now:${COLD.thread}`, text: BUTTON_CALL_ME_NOW } });
    await post(db.store, tapEnv, WARM.digits, { type: 'text', text: { body: 'abhi call karo' } });
    expect(woken).toBe(0);
    await tick(db.store, tapEnv);
    const bodies = meta.requests.map((q) => (q.body.text as { body: string } | undefined)?.body);
    expect(bodies).toEqual([REPLY_YES_IN_HOURS, REPLY_FALLBACK]);
  });

  describe('off is today, byte for byte, on the wire to Meta', () => {
    /** One tick with a warm notice, a cold question and two replies queued; the raw bodies sent. */
    async function wireOf(env: NodeJS.ProcessEnv, tapOn: boolean) {
      const db = databaseDouble(tapOn);
      db.queue(WARM.thread, 'warm_notice', null);
      db.queue(COLD.thread, 'cold_question', null);
      db.queue(COLD.thread, 'reply', 'yes_in_hours');
      db.queue(WARM.thread, 'reply', 'fallback');
      wire.length = 0;
      const r = await tick(db.store, env);
      expect(r).toMatchObject({ claimed: 4, sent: 4, failed: 0 });
      return { bodies: [...wire], calls: db.calls };
    }

    it('today (no tap setting at all) sends today\'s warm template', async () => {
      const today = await wireOf(base, false);
      expect(today.bodies).toHaveLength(4);
      expect(JSON.parse(today.bodies[0]!).template.name).toBe('christy_warm_before_call_v1');
      expect(today.calls).not.toContain('tapChoose');
      expect(today.calls).not.toContain('tapFollowups');
    });

    it('armed + named but the database switch off: identical bytes', async () => {
      const today = await wireOf(base, false);
      const off = await wireOf(tapEnv, false);
      expect(off.bodies).toEqual(today.bodies);
      expect(off.calls).toContain('tapChoose'); // asked, answered plain
    });

    it('armed, switch on, but no template name: identical bytes and the database is not asked', async () => {
      const today = await wireOf(base, false);
      const noName = await wireOf({ ...base, WHATSAPP_TAP_ENABLED: 'true' } as NodeJS.ProcessEnv, true);
      expect(noName.bodies).toEqual(today.bodies);
      expect(noName.calls).not.toContain('tapChoose');
    });

    it('template named but WHATSAPP_TAP_ENABLED unset, switch on: identical bytes, no tap call at all', async () => {
      const today = await wireOf(base, false);
      const unarmed = await wireOf({ ...base, WHATSAPP_TEMPLATE_WARM_TAP: 'christy_warm_tap_v1' } as NodeJS.ProcessEnv, true);
      expect(unarmed.bodies).toEqual(today.bodies);
      expect(unarmed.calls).not.toContain('tapChoose');
      expect(unarmed.calls).not.toContain('tapFollowups');
    });

    it('on: only the warm notice differs (the tap template); the other three bodies are today\'s', async () => {
      const today = await wireOf(base, false);
      const on = await wireOf(tapEnv, true);
      expect(on.bodies.slice(1)).toEqual(today.bodies.slice(1));
      expect(JSON.parse(on.bodies[0]!).template.name).toBe('christy_warm_tap_v1');
      expect(on.bodies[0]).not.toEqual(today.bodies[0]);
    });
  });
});
