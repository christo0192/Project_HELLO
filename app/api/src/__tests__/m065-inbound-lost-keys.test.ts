/**
 * The bot is lost four minutes into a conversation, and the caller then uses the keys of the recorded message.
 * From Plivo's requests to the database calls everything is real, except the database itself: `Row` holds the
 * one call and follows the rules of the SQL (`phone_callback_digits` with its 180 seconds from the greeting,
 * `phone_inbound_mark_bridged`, `phone_inbound_bot_lost`). The SQL has its own tests.
 */
import express from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadPlivoCallbackConfig } from '../integrations/plivo-callback/config.js';
import { createPlivoCallbackRouter } from '../integrations/plivo-callback/router.js';
import { createInboundCallStore } from '../integrations/plivo-callback/inbound-store.js';
import { createPlivoCallbackStore } from '../integrations/plivo-callback/stores.js';
import { plivoV3Signature } from '../integrations/plivo-phone/verify.js';
import { BASE, CALL_UUID, FROM, KEY, LINE, MOUNT, NOW, ON_ENV, SIGNING_TOKEN } from './support/plivo-callback-cases.js';
import { BOT, callerLeg, inboundConfig, SESSION, world } from './support/inbound-world.js';

const GOODBYE = '<Response><Speak voice="WOMAN" language="en-US">Thank you for calling. Goodbye.</Speak><Hangup/></Response>';
type LostSql = 'there' | 'missing' | 'slow' | 'not_found';

function database(lostSql: LostSql) {
  const row = { step: 'greeted', greetedAt: Date.now() };
  const did = { optOuts: 0, callBacks: 0, marked: 0 };
  const answer = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === 'end_phone_inbound_attempt_for_call') return { status: 'answered', room_name: null };
    if (name === 'phone_inbound_mark_bridged') { did.marked += 1; row.step = 'done'; return { status: 'ok' }; }
    if (name === 'phone_inbound_bot_lost') {
      if (lostSql === 'missing') throw new Error('no such function');
      if (lostSql === 'slow') await new Promise((r) => { setTimeout(r, 2_300); });
      if (lostSql === 'not_found') return { status: 'not_found' };
      Object.assign(row, { step: 'greeted', greetedAt: Date.parse(args.p_now as string) });
      return { status: 'ok' };
    }
    if (name !== 'phone_callback_digits') throw new Error(`not expected: ${name}`);
    if (row.step === 'done' || Date.parse(args.p_now as string) - row.greetedAt >= 180_000) return { status: 'stale' };
    if (row.step === 'confirm_9') {
      row.step = 'done';
      if (args.p_digits !== '9') return { status: 'ok', say: 'goodbye', outcome: 'opt_out_cancelled' };
      did.optOuts += 1;
      return { status: 'ok', say: 'optout_done', outcome: 'opted_out' };
    }
    if (args.p_digits === '9') { row.step = 'confirm_9'; return { status: 'ok', say: 'confirm9', outcome: null }; }
    row.step = 'done';
    did.callBacks += 1;
    return { status: 'ok', say: 'press1', outcome: 'unmatched' };
  };
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => answer(name, args).then(
      (data) => ({ data, error: null }), (error: Error) => ({ data: null, error })),
  } as unknown as SupabaseClient;
  return { client, did };
}

/** A call that was bridged, talked for four minutes and then lost its bot. The Dial action comes next. */
async function lostAfterFourMinutes(lostSql: LostSql) {
  const db = database(lostSql);
  const store = createInboundCallStore(db.client);
  const t = world({
    take: { value: { claimed: true } }, sql: { value: BOT }, registered: { value: 'registered' },
    joinMs: 0, orphans: { value: [{ sessionId: SESSION, found: true, kind: 'inbound', state: 'human', endedAt: null }] },
  }, { end: store.end, markBridged: store.markBridged, botLost: store.botLost });
  const app = express();
  app.use(MOUNT, createPlivoCallbackRouter({
    config: loadPlivoCallbackConfig({ ...ON_ENV, PLIVO_AUTH_TOKEN: SIGNING_TOKEN } as NodeJS.ProcessEnv), clock: () => new Date(),
    audio: { usable: () => false }, inbound: { config: inboundConfig(), calls: t.calls }, store: createPlivoCallbackStore(db.client),
  }));
  const post = async (route: string, more: Record<string, string> = {}) => {
    const all = { CallUUID: CALL_UUID, From: FROM, To: LINE, ...more };
    return (await request(app).post(`${MOUNT}/${KEY}/${route}`).type('form').send(all)
      .set('X-Plivo-Signature-V3', plivoV3Signature(SIGNING_TOKEN, `${BASE}/${KEY}/${route}`, all, 'n')).set('X-Plivo-Signature-V3-Nonce', 'n')).text;
  };
  expect(await post('answer')).toContain('<Dial ');
  t.w.inRoom = [callerLeg];
  vi.setSystemTime(Date.now() + 240_000);
  t.w.joinMs = Number.POSITIVE_INFINITY;
  for (let looks = 0; t.did('delete').length === 0; looks += 1) {
    expect(looks).toBeLessThan(8);
    await vi.advanceTimersByTimeAsync(5_000);
    await new Promise((r) => { setTimeout(r, 150); });
  }
  return { post, did: db.did };
}

vi.setConfig({ testTimeout: 30_000 });
// Only the clock and the looks at the room are pretended; the short waits of the parts are real.
beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); });

it('9 twice: exactly one do-not-call entry', async () => {
  const t = await lostAfterFourMinutes('there');
  expect(await t.post('inbound-dial-result')).toContain('/digits');
  expect(await t.post('digits', { Digits: '9' })).toContain('press 9 again');
  await t.post('digits', { Digits: '9' });
  await t.post('digits', { Digits: '9' });
  expect(t.did).toEqual({ optOuts: 1, callBacks: 0, marked: 0 });
});
it('1: exactly one call back', async () => {
  const t = await lostAfterFourMinutes('there');
  expect(await t.post('inbound-dial-result')).toContain('/digits');
  expect(await t.post('digits', { Digits: '1' })).toContain('Thank you.');
  await t.post('digits', { Digits: '1' });
  expect(t.did).toEqual({ optOuts: 0, callBacks: 1, marked: 0 });
});
it.each(['missing', 'slow', 'not_found'] as const)('the function that makes the keys count is %s: goodbye, no key is offered', async (lostSql) => {
  const t = await lostAfterFourMinutes(lostSql);
  expect(await t.post('inbound-dial-result')).toBe(GOODBYE);
  expect(t.did.marked).toBe(0);
});
