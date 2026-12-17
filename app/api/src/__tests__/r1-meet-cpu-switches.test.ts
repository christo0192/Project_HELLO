/**
 * The three CPU switches for Lexy's voice in Meet (2026-12-18, audio RCA: the Recall `web_4_core` bot
 * is short of CPU in every call). All three default to today's behaviour byte for byte:
 *  - `R1_MEET_TILE_GOVERNOR` (hold | gentle) and `R1_MEET_TILE_MAX_QUALITY` (1..4), tile-config.ts,
 *    travel to the bridge page in the URL fragment beside `R1_MEET_TILE` (`&gov=gentle`, `&tmax=<n>`);
 *  - `R1_MEET_RECALL_VARIANT` (web | web_4_core | web_gpu), recall-bot.ts, is the create body's
 *    `variant.google_meet`.
 * A malformed value is read as the default with one closed alert; nothing fails a bot or a page.
 * Through the REAL Recall client over the offline fake, at create and in the human-present arm.
 */

import { describe, expect, it } from 'vitest';
import { armBridge } from '../lib/r1/meet/arm.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import {
  buildR1MeetCreateBotRequest,
  R1_MEET_RECALL_VARIANT,
  R1_MEET_RECALL_VARIANT_INVALID,
  r1MeetRecallVariantSwitch,
} from '../lib/r1/meet/recall-bot.js';
import { R1_MEET_DEFAULT_PROFILE_ID } from '../lib/r1/meet/profiles.js';
import type { R1MeetBooking } from '../lib/r1/meet/runtime-store.js';
import { r1MeetBridgePageUrl } from '../lib/r1/meet/ticket.js';
import { R1_MEET_TILE_SWITCH_INVALID, R1_MEET_TILE_TUNING_INVALID, r1MeetTileTuning } from '../lib/r1/meet/tile-config.js';
import { BRIDGE_PAGE_URL, createR1MeetHarness, type HarnessOptions, type R1MeetHarness } from './support/r1-meet-harness.js';

const TICKET = Buffer.alloc(32, 7).toString('base64url');
const VIDEO_OFF = { R1_MEET_VIDEO_ENABLED: 'off' };

const errors = (h: R1MeetHarness) => h.logs.filter((line) => line.level === 'error').map((line) => line.meta);
const createBody = (h: R1MeetHarness) => h.requests.find((request) => request.op === 'create')!.body as Record<string, any>;
const pageUrlOf = (body: Record<string, any>) => body.camera?.config?.url ?? body.output_media.camera.config.url;

async function createdWith(env: NodeJS.ProcessEnv, armAtCreate = true): Promise<{ h: R1MeetHarness; serialized: string; body: Record<string, any> }> {
  const h = createR1MeetHarness({ config: { armAtCreate }, env });
  const created = await h.createBooking();
  await expect(ensureBot(h.deps, created.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
  const body = createBody(h);
  return { h, serialized: JSON.stringify(body), body };
}

async function humanPresent(options: HarnessOptions): Promise<{ h: R1MeetHarness; booking: R1MeetBooking }> {
  let n = 0;
  const h = createR1MeetHarness({ random: (bytes) => Buffer.alloc(bytes, ++n), ...options });
  const created = await h.createBooking();
  await ensureBot(h.deps, created.bookingId, h.meta());
  const moved = await h.db.store.transition({
    bookingId: created.bookingId,
    from: 'bot_scheduled',
    to: 'human_present',
    reason: 'eligible',
    nowIso: new Date(h.now()).toISOString(),
  });
  expect(moved.status).toBe('ok');
  h.requests.length = 0;
  h.logs.length = 0;
  return { h, booking: (await h.db.store.getBooking(created.bookingId))! };
}

describe('R1_MEET_TILE_GOVERNOR and R1_MEET_TILE_MAX_QUALITY: the reading', () => {
  it.each([
    [{}, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: '' }, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: '  ' }, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: 'hold' }, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: ' HOLD ' }, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: 'gentle' }, 'gentle', null, false],
    [{ R1_MEET_TILE_GOVERNOR: ' Gentle ' }, 'gentle', null, false],
    [{ R1_MEET_TILE_GOVERNOR: 'gentler' }, 'hold', null, true],
    [{ R1_MEET_TILE_GOVERNOR: 'on' }, 'hold', null, true],
    [{ R1_MEET_TILE_MAX_QUALITY: '' }, 'hold', null, false],
    [{ R1_MEET_TILE_MAX_QUALITY: '1' }, 'hold', 1, false],
    [{ R1_MEET_TILE_MAX_QUALITY: ' 3 ' }, 'hold', 3, false],
    [{ R1_MEET_TILE_MAX_QUALITY: '4' }, 'hold', 4, false],
    [{ R1_MEET_TILE_MAX_QUALITY: '0' }, 'hold', null, true],
    [{ R1_MEET_TILE_MAX_QUALITY: '5' }, 'hold', null, true],
    [{ R1_MEET_TILE_MAX_QUALITY: '2.5' }, 'hold', null, true],
    [{ R1_MEET_TILE_MAX_QUALITY: 'high' }, 'hold', null, true],
    [{ R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '2' }, 'gentle', 2, false],
    [{ R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: 'x' }, 'gentle', null, true],
    [{ R1_MEET_TILE_GOVERNOR: 'x', R1_MEET_TILE_MAX_QUALITY: '3' }, 'hold', 3, true],
  ])('%j -> %s, max %s, invalid %s', (env, governor, maxQuality, invalid) => {
    expect(r1MeetTileTuning(env)).toEqual({ governor, maxQuality, invalid });
  });

  it('never throws on a strange environment', () => {
    expect(r1MeetTileTuning({ R1_MEET_TILE_GOVERNOR: 3 as unknown as string })).toEqual({ governor: 'hold', maxQuality: null, invalid: true });
    expect(r1MeetTileTuning({ R1_MEET_TILE_MAX_QUALITY: 3 as unknown as string })).toEqual({ governor: 'hold', maxQuality: null, invalid: true });
    expect(r1MeetTileTuning(undefined as unknown as NodeJS.ProcessEnv)).toEqual({ governor: 'hold', maxQuality: null, invalid: false });
  });
});

describe('the page URL', () => {
  it('the default tuning (or none) is exactly the URL before these switches', () => {
    const before = `${BRIDGE_PAGE_URL}#t=${TICKET}`;
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET)).toBe(before);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', null)).toBe(before);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', { governor: 'hold', maxQuality: null })).toBe(before);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', r1MeetTileTuning({}))).toBe(before);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'classic', r1MeetTileTuning({}))).toBe(`${before}&tile=classic`);
  });

  it('gentle and a limit add their keys after the ticket (and the tile marker), inside the fragment', () => {
    const base = `${BRIDGE_PAGE_URL}#t=${TICKET}`;
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', { governor: 'gentle', maxQuality: null })).toBe(`${base}&gov=gentle`);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', { governor: 'hold', maxQuality: 3 })).toBe(`${base}&tmax=3`);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', { governor: 'gentle', maxQuality: 2 })).toBe(`${base}&gov=gentle&tmax=2`);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'classic', { governor: 'gentle', maxQuality: 4 }))
      .toBe(`${base}&tile=classic&gov=gentle&tmax=4`);
    const url = new URL(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', { governor: 'gentle', maxQuality: 1 })!);
    expect(url.search).toBe('');
    const params = new URLSearchParams(url.hash.slice(1));
    expect([params.get('t'), params.get('gov'), params.get('tmax')]).toEqual([TICKET, 'gentle', '1']);
  });

  it('a limit outside 1..4 adds nothing; every validation rule still holds', () => {
    const base = `${BRIDGE_PAGE_URL}#t=${TICKET}`;
    for (const maxQuality of [0, 5, 2.5, Number.NaN]) {
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', { governor: 'hold', maxQuality })).toBe(base);
    }
    const tuning = { governor: 'gentle', maxQuality: 3 } as const;
    expect(r1MeetBridgePageUrl(`${BRIDGE_PAGE_URL}?x=1`, TICKET, 'glow', tuning)).toBeNull();
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, 'short', 'glow', tuning)).toBeNull();
  });
});

describe('R1_MEET_RECALL_VARIANT: the reading', () => {
  it.each([
    [undefined, 'web_4_core', false],
    ['', 'web_4_core', false],
    ['  ', 'web_4_core', false],
    ['web_4_core', 'web_4_core', false],
    ['web', 'web', false],
    ['web_gpu', 'web_gpu', false],
    [' WEB_GPU ', 'web_gpu', false],
    ['gpu', 'web_4_core', true],
    ['web_8_core', 'web_4_core', true],
    ['web-gpu', 'web_4_core', true],
  ])('%j -> %s, invalid %s', (value, variant, invalid) => {
    expect(r1MeetRecallVariantSwitch(value === undefined ? {} : { R1_MEET_RECALL_VARIANT: value })).toEqual({ variant, invalid });
  });

  it('never throws on a strange environment', () => {
    expect(r1MeetRecallVariantSwitch(undefined)).toEqual({ variant: 'web_4_core', invalid: false });
    expect(r1MeetRecallVariantSwitch({ R1_MEET_RECALL_VARIANT: 4 as unknown as string })).toEqual({ variant: 'web_4_core', invalid: true });
  });

  it('the builder takes only a known variant; anything else is web_4_core, never a failure', () => {
    const booking = { bookingId: '11111111-2222-4333-8444-555555555555', meetingUrl: 'https://meet.google.com/abc-defg-hij', slotStart: '2026-12-20T10:00:00.000Z' };
    const settings = { realtimeWebhookUrl: 'https://api.example.test/hook', botNameOverride: null, googleLoginGroupId: null };
    const plain = buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, booking, settings);
    expect(plain.ok).toBe(true);
    for (const variant of ['web_4_core', 'nope', '', null, 7] as unknown[]) {
      const result = buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, booking, { ...settings, variant: variant as never });
      expect(JSON.stringify(result)).toBe(JSON.stringify(plain));
    }
    for (const variant of ['web', 'web_gpu'] as const) {
      const result = buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, booking, { ...settings, variant });
      expect(result.ok && result.body.variant).toEqual({ google_meet: variant });
      // Nothing else of the body changes.
      expect(JSON.stringify(result)).toBe(JSON.stringify(plain).replace('"google_meet":"web_4_core"', `"google_meet":"${variant}"`));
    }
    expect(R1_MEET_RECALL_VARIANT).toBe('web_4_core');
  });
});

describe('at create: all three unset is today', () => {
  it('the create body with all three unset is byte for byte the body with each one set to its default value, and no alert', async () => {
    for (const armAtCreate of [true, false]) {
      const unset = await createdWith({ ...VIDEO_OFF }, armAtCreate);
      const explicit = await createdWith({
        ...VIDEO_OFF,
        R1_MEET_TILE_GOVERNOR: 'hold',
        R1_MEET_TILE_MAX_QUALITY: '',
        R1_MEET_RECALL_VARIANT: 'web_4_core',
      }, armAtCreate);
      const blank = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: ' ', R1_MEET_TILE_MAX_QUALITY: ' ', R1_MEET_RECALL_VARIANT: ' ' }, armAtCreate);
      expect(explicit.serialized).toBe(unset.serialized);
      expect(blank.serialized).toBe(unset.serialized);
      expect(unset.body.variant).toEqual({ google_meet: 'web_4_core' });
      if (armAtCreate) {
        expect(pageUrlOf(unset.body)).toMatch(/#t=[A-Za-z0-9_-]+$/);
      } else {
        expect(unset.body.output_media).toBeUndefined();
      }
      for (const run of [unset, explicit, blank]) expect(errors(run.h)).toEqual([]);
    }
  });

  it('gentle and a limit change only the page URL, after the ticket, with no alert', async () => {
    const unset = await createdWith({ ...VIDEO_OFF });
    const url = pageUrlOf(unset.body) as string;
    const gentle = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'gentle' });
    expect(gentle.serialized).toBe(unset.serialized.replace(url, `${url}&gov=gentle`));
    const both = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '3', R1_MEET_TILE: 'classic' });
    expect(both.serialized).toBe(unset.serialized.replace(url, `${url}&tile=classic&gov=gentle&tmax=3`));
    expect(errors(gentle.h)).toEqual([]);
    expect(errors(both.h)).toEqual([]);
  });

  it('a malformed tuning value: today\'s URL and ONE closed alert; the value is never logged', async () => {
    const unset = await createdWith({ ...VIDEO_OFF });
    const bad = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'sparkly', R1_MEET_TILE_MAX_QUALITY: 'glitter' });
    expect(bad.serialized).toBe(unset.serialized);
    expect(errors(bad.h)).toEqual([{ error_category: R1_MEET_TILE_TUNING_INVALID }]);
    expect(JSON.stringify(bad.h.logs)).not.toMatch(/sparkly|glitter/);
  });

  it('the tuning is not read when no page goes into the body (arm at create off): no alert', async () => {
    const bad = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'sparkly' }, false);
    expect(errors(bad.h)).toEqual([]);
  });

  it('web_gpu changes only the variant; a malformed size is web_4_core with ONE closed alert and the bot is still created', async () => {
    const unset = await createdWith({ ...VIDEO_OFF });
    const gpu = await createdWith({ ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu' });
    expect(gpu.body.variant).toEqual({ google_meet: 'web_gpu' });
    // The ticket differs per booking; compare everything but the page URL and the variant.
    const strip = (run: { body: Record<string, any> }) => JSON.stringify({ ...run.body, output_media: null, variant: null, metadata: null, meeting_url: null, join_at: null });
    expect(strip(gpu)).toBe(strip(unset));
    expect(errors(gpu.h)).toEqual([]);
    const bad = await createdWith({ ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_9000' });
    expect(bad.serialized).toBe(unset.serialized);
    expect(errors(bad.h)).toEqual([{ error_category: R1_MEET_RECALL_VARIANT_INVALID }]);
    expect(JSON.stringify(bad.h.logs)).not.toContain('web_9000');
  });

  it('every bad value at once: today\'s body and one alert each, never an exception', async () => {
    const unset = await createdWith({ ...VIDEO_OFF });
    const bad = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE: 'x', R1_MEET_TILE_GOVERNOR: 'x', R1_MEET_TILE_MAX_QUALITY: 'x', R1_MEET_RECALL_VARIANT: 'x' });
    const url = pageUrlOf(unset.body) as string;
    expect(bad.serialized).toBe(unset.serialized.replace(url, `${url}&tile=classic`));
    expect(errors(bad.h)).toEqual([
      { error_category: R1_MEET_TILE_SWITCH_INVALID },
      { error_category: R1_MEET_TILE_TUNING_INVALID },
      { error_category: R1_MEET_RECALL_VARIANT_INVALID },
    ]);
  });
});

describe('the human-present arm', () => {
  const outputMedia = (h: R1MeetHarness) => h.requests.filter((request) => request.op === 'output_media');

  it('unset: today\'s page URL; gentle and a limit: their keys; malformed: today\'s and one alert', async () => {
    const cases: Array<[NodeJS.ProcessEnv, string, unknown[]]> = [
      [{ ...VIDEO_OFF }, '', []],
      [{ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'hold', R1_MEET_TILE_MAX_QUALITY: '' }, '', []],
      [{ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'gentle' }, '&gov=gentle', []],
      [{ ...VIDEO_OFF, R1_MEET_TILE_MAX_QUALITY: '4' }, '&tmax=4', []],
      [{ ...VIDEO_OFF, R1_MEET_TILE: 'classic', R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '2' }, '&tile=classic&gov=gentle&tmax=2', []],
      [{ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'nope' }, '', [{ error_category: R1_MEET_TILE_TUNING_INVALID }]],
    ];
    for (const [env, suffix, alerts] of cases) {
      const { h, booking } = await humanPresent({ env });
      await expect(armBridge(h.deps, booking, h.meta())).resolves.toMatchObject({ code: 'armed' });
      const url = pageUrlOf(outputMedia(h)[0]!.body as Record<string, any>) as string;
      const ticket = Buffer.alloc(32, 1).toString('base64url');
      expect(url).toBe(`${BRIDGE_PAGE_URL}#t=${ticket}${suffix}`);
      expect(errors(h)).toEqual(alerts);
    }
  });
});
