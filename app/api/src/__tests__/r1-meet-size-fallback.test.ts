/**
 * The independent tester's two findings on the Meet CPU switches (2026-12-18), fixed:
 *  - D1: a switch read that throws (an env object with a getter) reads as the default with the one
 *    closed alert; it never fails `ensureBot`.
 *  - H2: a bot size (`R1_MEET_RECALL_VARIANT`) Recall refuses for its body no longer loses the
 *    interview: the same body goes once more at web_4_core under `<key>-v4`, with one alert
 *    `r1_meet_recall_variant_refused`, and web_4_core stays for the rest of the run. At once when the
 *    refusal names `variant`; otherwise only for the last body today's fallbacks would send, so a
 *    refusal about something else takes today's fallbacks first. Unset (web_4_core): today exactly.
 * Through the REAL Recall client over the offline fake.
 */

import { describe, expect, it } from 'vitest';
import type { RecallTransportRequest } from '../integrations/recall/client.js';
import { armBridge } from '../lib/r1/meet/arm.js';
import {
  ensureBot,
  R1_MEET_RECALL_VARIANT_REFUSED,
  R1_MEET_VIDEO_CREATE_REJECTED,
  r1MeetSizeFallbackIdempotencyKey,
} from '../lib/r1/meet/bot-flow.js';
import { R1_MEET_ALERTS } from '../lib/r1/meet/recall-actions.js';
import { R1_MEET_RECALL_VARIANT_INVALID, r1MeetRecallVariantSwitch } from '../lib/r1/meet/recall-bot.js';
import { r1MeetTicketDigest } from '../lib/r1/meet/ticket.js';
import { R1_MEET_TILE_TUNING_INVALID, r1MeetTileTuning } from '../lib/r1/meet/tile-config.js';
import { BRIDGE_SOURCE, createR1MeetHarness, type HarnessOptions, type R1MeetHarness, type RecallOp } from './support/r1-meet-harness.js';

const VIDEO_OFF = { R1_MEET_VIDEO_ENABLED: 'off', R1_MEET_MEDIA_REQUIRED: 'off' };
const VIDEO_ON = { R1_MEET_MEDIA_REQUIRED: 'off' };

function throwingOn(name: string, base: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: Record<string, unknown> = { ...base };
  Object.defineProperty(env, name, { enumerable: true, get: () => { throw new Error('secret store unavailable'); } });
  return env as NodeJS.ProcessEnv;
}

type Sent = { key: string; size: unknown; video: boolean };
/** Every create as sent: its Idempotency-Key, its size and whether it asked for video. */
const sent = (h: R1MeetHarness): Sent[] => h.requests
  .filter((request) => request.op === 'create')
  .map((request) => {
    const body = request.body as { variant?: { google_meet?: unknown }; recording_config?: { video_mixed_mp4?: unknown } };
    return {
      key: request.headers['idempotency-key']!,
      size: body.variant?.google_meet,
      video: body.recording_config?.video_mixed_mp4 !== undefined && body.recording_config?.video_mixed_mp4 !== null,
    };
  });
const errors = (h: R1MeetHarness) => h.logs.filter((line) => line.level === 'error').map((line) => line.meta);
const categories = (h: R1MeetHarness) => errors(h).map((meta) => meta.error_category);

const sizeOf = (req: RecallTransportRequest): unknown => {
  try {
    return (JSON.parse(req.body ?? 'null') as { variant?: { google_meet?: unknown } } | null)?.variant?.google_meet;
  } catch {
    return undefined;
  }
};
/** Recall refuses every create of `size` (up to `times`) with a 400 naming `fields`. */
function refuseSize(h: R1MeetHarness, size: string, fields: Record<string, string[]>, times = 6): void {
  for (let i = 0; i < times; i += 1) {
    h.intercept((req: RecallTransportRequest, op: RecallOp) => op === 'create' && sizeOf(req) === size, { status: 400, body: fields });
  }
}
/** Recall refuses every create (up to `times`), whatever its size, with a 400 naming `fields`. */
function refuseAll(h: R1MeetHarness, fields: Record<string, string[]>, times = 6): void {
  for (let i = 0; i < times; i += 1) h.intercept('create', { status: 400, body: fields });
}

const SIZE_REFUSAL = { variant: ['web_gpu is not enabled for this account.'] };
const OTHER_REFUSAL = { recording_config: ['Invalid.'] };

async function run(env: NodeJS.ProcessEnv, arrange: (h: R1MeetHarness) => void = () => undefined, options: Omit<HarnessOptions, 'env'> = {}) {
  const h = createR1MeetHarness({ ...options, env });
  const booking = await h.createBooking();
  arrange(h);
  const result = await ensureBot(h.deps, booking.bookingId, h.meta());
  return { h, booking, result, key: sent(h)[0]!.key };
}

describe('D1: a switch read that throws is the default plus the alert, never an exception', () => {
  // From the tester's scratch defect tests (assertions unchanged), plus what the default is.
  it('r1MeetTileTuning, R1_MEET_TILE_GOVERNOR getter throws', () => {
    expect(() => r1MeetTileTuning(throwingOn('R1_MEET_TILE_GOVERNOR'))).not.toThrow();
    expect(r1MeetTileTuning(throwingOn('R1_MEET_TILE_GOVERNOR'))).toEqual({ governor: 'hold', maxQuality: null, invalid: true });
  });
  it('r1MeetTileTuning, R1_MEET_TILE_MAX_QUALITY getter throws', () => {
    expect(() => r1MeetTileTuning(throwingOn('R1_MEET_TILE_MAX_QUALITY'))).not.toThrow();
    expect(r1MeetTileTuning(throwingOn('R1_MEET_TILE_MAX_QUALITY', { R1_MEET_TILE_GOVERNOR: 'gentle' })))
      .toEqual({ governor: 'gentle', maxQuality: null, invalid: true });
  });
  it('r1MeetRecallVariantSwitch, R1_MEET_RECALL_VARIANT getter throws', () => {
    expect(() => r1MeetRecallVariantSwitch(throwingOn('R1_MEET_RECALL_VARIANT'))).not.toThrow();
    expect(r1MeetRecallVariantSwitch(throwingOn('R1_MEET_RECALL_VARIANT'))).toEqual({ variant: 'web_4_core', invalid: true });
  });
  it('ensureBot still creates the bot when the size switch read throws', async () => {
    const h = createR1MeetHarness({ env: throwingOn('R1_MEET_RECALL_VARIANT', VIDEO_OFF) });
    const booking = await h.createBooking();
    await expect(ensureBot(h.deps, booking.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(sent(h).map((s) => s.size)).toEqual(['web_4_core']);
    expect(errors(h)).toEqual([{ error_category: R1_MEET_RECALL_VARIANT_INVALID }]);
  });
  it('ensureBot (armed at create) still creates the bot when the governor switch read throws', async () => {
    const h = createR1MeetHarness({ config: { armAtCreate: true }, env: throwingOn('R1_MEET_TILE_GOVERNOR', VIDEO_OFF) });
    const booking = await h.createBooking();
    await expect(ensureBot(h.deps, booking.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(errors(h)).toEqual([{ error_category: R1_MEET_TILE_TUNING_INVALID }]);
  });
  it('the human-present arm still arms when the governor switch read throws', async () => {
    let n = 0;
    const h = createR1MeetHarness({ random: (bytes) => Buffer.alloc(bytes, ++n), env: throwingOn('R1_MEET_TILE_MAX_QUALITY', VIDEO_OFF) });
    const created = await h.createBooking();
    await ensureBot(h.deps, created.bookingId, h.meta());
    await h.db.store.transition({ bookingId: created.bookingId, from: 'bot_scheduled', to: 'human_present', reason: 'eligible', nowIso: new Date(h.now()).toISOString() });
    h.logs.length = 0;
    const booking = (await h.db.store.getBooking(created.bookingId))!;
    await expect(armBridge(h.deps, booking, h.meta())).resolves.toMatchObject({ code: 'armed' });
    expect(errors(h)).toEqual([{ error_category: R1_MEET_TILE_TUNING_INVALID }]);
  });
});

describe('H2: a size Recall refuses falls back to web_4_core once', () => {
  // From the tester's scratch defect tests. CHANGED (fix): they printed the outcome; they now pin it.
  it('video off, web_gpu refused with a 400 on the variant: the interview still gets a web_4_core bot', async () => {
    const h = createR1MeetHarness({ env: { ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu' } });
    const booking = await h.createBooking();
    h.recall.failNext(400, { body: { variant: ['web_gpu is not enabled for this account.'] } });
    const result = await ensureBot(h.deps, booking.bookingId, h.meta());
    expect(result).toMatchObject({ code: 'bot_scheduled' });
    const key = sent(h)[0]!.key;
    expect(sent(h)).toEqual([
      { key, size: 'web_gpu', video: false },
      { key: `${key}-v4`, size: 'web_4_core', video: false },
    ]);
    expect(errors(h)).toEqual([{ error_category: R1_MEET_RECALL_VARIANT_REFUSED, error_type: 'bad_request', http_status: 400 }]);
  });
  it('video on, web_gpu refused twice (the size, then the -v4 body): the no-video fallback is web_4_core', async () => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off', R1_MEET_RECALL_VARIANT: 'web_gpu' } });
    const booking = await h.createBooking();
    h.recall.failNext(400, { body: { variant: ['Not enabled.'] } });
    h.recall.failNext(400, { body: { variant: ['Not enabled.'] } });
    const result = await ensureBot(h.deps, booking.bookingId, h.meta());
    const creates = sent(h);
    expect(creates.some((v) => v.size === 'web_4_core')).toBe(true);
    expect(result).toMatchObject({ code: 'bot_scheduled' });
    const key = creates[0]!.key;
    expect(creates).toEqual([
      { key, size: 'web_gpu', video: true },
      { key: `${key}-v4`, size: 'web_4_core', video: true },
      { key: `${key}-nv`, size: 'web_4_core', video: false },
    ]);
    expect(categories(h)).toEqual([R1_MEET_RECALL_VARIANT_REFUSED, R1_MEET_VIDEO_CREATE_REJECTED]);
  });

  it.each([
    ['web_gpu, video off', 'web_gpu', VIDEO_OFF, false],
    ['web_gpu, video on', 'web_gpu', VIDEO_ON, true],
    ['web (0.25 core), video off', 'web', VIDEO_OFF, false],
    ['web (0.25 core), video on', 'web', VIDEO_ON, true],
  ] as const)('%s, refused naming `variant`: [<key> size, <key>-v4 web_4_core], video kept', async (_label, size, base, video) => {
    const { h, result, key } = await run({ ...base, R1_MEET_RECALL_VARIANT: size }, (h) => refuseSize(h, size, SIZE_REFUSAL));
    expect(result).toMatchObject({ code: 'bot_scheduled' });
    expect(sent(h)).toEqual([
      { key, size, video },
      { key: r1MeetSizeFallbackIdempotencyKey(key), size: 'web_4_core', video },
    ]);
    expect(errors(h)).toEqual([{ error_category: R1_MEET_RECALL_VARIANT_REFUSED, error_type: 'bad_request', http_status: 400 }]);
    expect(JSON.stringify(h.logs)).not.toMatch(/web_gpu|"web"|not enabled/);
  });

  it('video on, web_gpu refused WITHOUT naming `variant`: today\'s -nv first at web_gpu, then -nv-v4 at web_4_core', async () => {
    const { h, result, key } = await run({ ...VIDEO_ON, R1_MEET_RECALL_VARIANT: 'web_gpu' }, (h) => refuseSize(h, 'web_gpu', { detail: ['Not allowed.'] }));
    expect(result).toMatchObject({ code: 'bot_scheduled' });
    expect(sent(h)).toEqual([
      { key, size: 'web_gpu', video: true },
      { key: `${key}-nv`, size: 'web_gpu', video: false },
      { key: `${key}-nv-v4`, size: 'web_4_core', video: false },
    ]);
    expect(categories(h)).toEqual([R1_MEET_VIDEO_CREATE_REJECTED, R1_MEET_RECALL_VARIANT_REFUSED]);
  });

  it('armed at create: the -v4 body carries the same page and ticket, and that ticket is the one armed', async () => {
    const { h, booking, result, key } = await run(
      { ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu', R1_MEET_TILE_GOVERNOR: 'gentle' },
      (h) => refuseSize(h, 'web_gpu', SIZE_REFUSAL),
      { config: { armAtCreate: true } },
    );
    expect(result).toMatchObject({ code: 'bot_scheduled' });
    const creates = h.requests.filter((request) => request.op === 'create');
    const urlOf = (body: unknown) => (body as { output_media: { camera: { config: { url: string } } } }).output_media.camera.config.url;
    expect(urlOf(creates[1]!.body)).toBe(urlOf(creates[0]!.body));
    expect(JSON.stringify(creates[1]!.body)).toBe(JSON.stringify(creates[0]!.body).replace('"google_meet":"web_gpu"', '"google_meet":"web_4_core"'));
    expect(creates[1]!.headers['idempotency-key']).toBe(`${key}-v4`);
    const ticket = new URLSearchParams(urlOf(creates[1]!.body).split('#')[1]).get('t')!;
    expect(h.db.booking(booking.bookingId)!.ticket_digest).toBe(r1MeetTicketDigest(ticket, BRIDGE_SOURCE));
  });

  it('the bot replace path: a new generation, a new key, the same one fallback', async () => {
    const { h, booking, key } = await run({ ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu' }, (h) => refuseSize(h, 'web_gpu', SIZE_REFUSAL, 1));
    const before = (await h.db.store.getBooking(booking.bookingId))!;
    const replaced = await h.db.store.setBot({
      bookingId: booking.bookingId,
      action: 'replace',
      expectedVersion: before.version,
      expectedKeyAttempt: before.keyAttempt,
      nowIso: new Date(h.now()).toISOString(),
    });
    expect(replaced.status).toBe('ok');
    h.requests.length = 0;
    h.logs.length = 0;
    refuseSize(h, 'web_gpu', SIZE_REFUSAL, 1);
    await expect(ensureBot(h.deps, booking.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    const second = sent(h);
    expect(second[0]!.key).not.toBe(key);
    expect(second).toEqual([
      { key: second[0]!.key, size: 'web_gpu', video: false },
      { key: `${second[0]!.key}-v4`, size: 'web_4_core', video: false },
    ]);
    expect(categories(h)).toEqual([R1_MEET_RECALL_VARIANT_REFUSED]);
  });

  it('the human-present arm creates no bot and sends no size, whatever the size switch', async () => {
    let n = 0;
    const h = createR1MeetHarness({ random: (bytes) => Buffer.alloc(bytes, ++n), env: { ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu' } });
    const created = await h.createBooking();
    refuseSize(h, 'web_gpu', SIZE_REFUSAL, 1);
    await ensureBot(h.deps, created.bookingId, h.meta());
    await h.db.store.transition({ bookingId: created.bookingId, from: 'bot_scheduled', to: 'human_present', reason: 'eligible', nowIso: new Date(h.now()).toISOString() });
    h.requests.length = 0;
    h.logs.length = 0;
    const booking = (await h.db.store.getBooking(created.bookingId))!;
    await expect(armBridge(h.deps, booking, h.meta())).resolves.toMatchObject({ code: 'armed' });
    // The arm reads the bot (GET) and sends the page (output_media): no create, no size anywhere.
    expect(h.requests.map((request) => request.op)).toEqual(['get', 'output_media']);
    expect(JSON.stringify(h.requests.map((request) => request.body))).not.toContain('google_meet');
    expect(errors(h)).toEqual([]);
  });
});

describe('H2: a refusal that is not about the size is never hidden', () => {
  it('video off, every create refused for another field: the same failure as today, one extra create', async () => {
    const today = await run({ ...VIDEO_OFF }, (h) => refuseAll(h, OTHER_REFUSAL));
    const gpu = await run({ ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu' }, (h) => refuseAll(h, OTHER_REFUSAL));
    expect(today.result).toMatchObject({ code: 'bot_create_failed' });
    expect(gpu.result).toEqual(today.result);
    expect(sent(today.h)).toEqual([{ key: today.key, size: 'web_4_core', video: false }]);
    expect(sent(gpu.h)).toEqual([
      { key: gpu.key, size: 'web_gpu', video: false },
      { key: `${gpu.key}-v4`, size: 'web_4_core', video: false },
    ]);
    expect(categories(today.h)).toEqual([R1_MEET_ALERTS.botCreateFailed]);
    expect(categories(gpu.h)).toEqual([R1_MEET_RECALL_VARIANT_REFUSED, R1_MEET_ALERTS.botCreateFailed]);
    expect(gpu.h.db.booking(gpu.booking.bookingId)!.status).toBe(today.h.db.booking(today.booking.bookingId)!.status);
  });

  it('video on, every create refused for another field: today\'s fallbacks at the size, then one web_4_core try, the same failure', async () => {
    const today = await run({ ...VIDEO_ON }, (h) => refuseAll(h, OTHER_REFUSAL));
    const gpu = await run({ ...VIDEO_ON, R1_MEET_RECALL_VARIANT: 'web_gpu' }, (h) => refuseAll(h, OTHER_REFUSAL));
    expect(today.result).toMatchObject({ code: 'bot_create_failed' });
    expect(gpu.result).toEqual(today.result);
    expect(sent(today.h)).toEqual([
      { key: today.key, size: 'web_4_core', video: true },
      { key: `${today.key}-nv`, size: 'web_4_core', video: false },
    ]);
    expect(sent(gpu.h)).toEqual([
      { key: gpu.key, size: 'web_gpu', video: true },
      { key: `${gpu.key}-nv`, size: 'web_gpu', video: false },
      { key: `${gpu.key}-nv-v4`, size: 'web_4_core', video: false },
    ]);
    expect(categories(today.h)).toEqual([R1_MEET_VIDEO_CREATE_REJECTED, R1_MEET_ALERTS.botCreateFailed]);
    expect(categories(gpu.h)).toEqual([R1_MEET_VIDEO_CREATE_REJECTED, R1_MEET_RECALL_VARIANT_REFUSED, R1_MEET_ALERTS.botCreateFailed]);
  });

  it('the size named, then the -v4 body refused for another field: today\'s video fallback at web_4_core, then the same failure', async () => {
    const { h, result, key } = await run({ ...VIDEO_ON, R1_MEET_RECALL_VARIANT: 'web_gpu' }, (h) => {
      h.intercept('create', { status: 400, body: SIZE_REFUSAL });
      refuseAll(h, OTHER_REFUSAL);
    });
    expect(result).toMatchObject({ code: 'bot_create_failed' });
    expect(sent(h)).toEqual([
      { key, size: 'web_gpu', video: true },
      { key: `${key}-v4`, size: 'web_4_core', video: true },
      { key: `${key}-nv`, size: 'web_4_core', video: false },
    ]);
    expect(categories(h)).toEqual([R1_MEET_RECALL_VARIANT_REFUSED, R1_MEET_VIDEO_CREATE_REJECTED, R1_MEET_ALERTS.botCreateFailed]);
  });

  it('unset (web_4_core): a refusal naming `variant` adds nothing: today\'s one create and failure', async () => {
    const { h, result, key } = await run({ ...VIDEO_OFF }, (h) => refuseAll(h, SIZE_REFUSAL));
    expect(result).toMatchObject({ code: 'bot_create_failed' });
    expect(sent(h)).toEqual([{ key, size: 'web_4_core', video: false }]);
    expect(categories(h)).toEqual([R1_MEET_ALERTS.botCreateFailed]);
  });
});

describe('H2: only a refusal counts (no size fallback on 5xx, 429 or a timeout)', () => {
  it.each([503, 500, 429])('HTTP %s on a web_gpu create: one create, today\'s retry handling, no size alert', async (status) => {
    const today = await run({ ...VIDEO_OFF }, (h) => h.intercept('create', { status }));
    const gpu = await run({ ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu' }, (h) => h.intercept('create', { status }));
    expect(sent(gpu.h)).toEqual([{ key: gpu.key, size: 'web_gpu', video: false }]);
    expect(gpu.result).toEqual(today.result);
    expect(categories(gpu.h)).toEqual(categories(today.h));
    expect(categories(gpu.h)).not.toContain(R1_MEET_RECALL_VARIANT_REFUSED);
  });

  it('a timeout on a web_gpu create: one create, no size fallback', async () => {
    const today = await run({ ...VIDEO_OFF }, (h) => h.intercept('create', 'hang'), { timeoutMs: 5 });
    const gpu = await run({ ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu' }, (h) => h.intercept('create', 'hang'), { timeoutMs: 5 });
    expect(sent(gpu.h)).toEqual([{ key: gpu.key, size: 'web_gpu', video: false }]);
    expect(gpu.result).toEqual(today.result);
    expect(categories(gpu.h)).not.toContain(R1_MEET_RECALL_VARIANT_REFUSED);
  });

  it('a refusal of the key or the credit (401, 402, 403) is not a body refusal: no size fallback', async () => {
    for (const status of [401, 402, 403]) {
      const gpu = await run({ ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu' }, (h) => h.intercept('create', { status }));
      expect(sent(gpu.h), String(status)).toHaveLength(1);
      expect(categories(gpu.h)).not.toContain(R1_MEET_RECALL_VARIANT_REFUSED);
    }
  });
});
