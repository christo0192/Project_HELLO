/**
 * Independent tests of the three Meet CPU switches (2026-12-18, audio RCA section 4 fixes 2 and 3),
 * written from the switch definitions and the hard rules, not from the implementation:
 *
 *   R1_MEET_TILE_GOVERNOR      unset, blank, garbage = hold (today); `gentle`
 *   R1_MEET_TILE_MAX_QUALITY   unset, garbage = no limit; `1`..`4`
 *   R1_MEET_RECALL_VARIANT     unset, garbage = `web_4_core` (garbage: one alert); Recall's documented
 *                              Google Meet sizes `web`, `web_4_core`, `web_gpu`
 *
 *   - all unset: the Recall create body and the bridge page URL are today's, byte for byte, on every
 *     create path (first create, the refused-body fallback, a public booking, the human-present arm);
 *   - a bad value never fails or delays a bot: it reads as the default, with exactly one closed alert
 *     per bot request or arm, and no value that is not from a closed list is ever logged;
 *   - the values travel only in the fragment of the page URL the API itself builds for Recall: the
 *     ticket stays the first `t`, the query stays empty, the armed ticket digest still matches;
 *   - the three names stay out of `config/environment.schema.json`, like `R1_MEET_TILE`, so the
 *     environment contract (scripts/check-env-contract.mjs) is unchanged.
 *
 * Offline: the REAL Recall client over the Recall fake (support/r1-meet-harness.ts). No network.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { armBridge } from '../lib/r1/meet/arm.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import {
  buildR1MeetCreateBotRequest,
  R1_MEET_RECALL_VARIANT,
  R1_MEET_RECALL_VARIANT_INVALID,
  r1MeetRecallVariantSwitch,
} from '../lib/r1/meet/recall-bot.js';
import type { R1MeetBooking } from '../lib/r1/meet/runtime-store.js';
import { R1_MEET_TICKET_PATTERN, r1MeetBridgePageUrl, r1MeetTicketDigest } from '../lib/r1/meet/ticket.js';
import { R1_MEET_TILE_SWITCH_INVALID, R1_MEET_TILE_TUNING_INVALID, r1MeetTileTuning } from '../lib/r1/meet/tile-config.js';
import {
  BRIDGE_PAGE_URL,
  BRIDGE_SOURCE,
  MEET_URL,
  REALTIME_URL,
  createR1MeetHarness,
  fixtureId,
  type HarnessOptions,
  type R1MeetHarness,
} from './support/r1-meet-harness.js';

const TICKET = Buffer.alloc(32, 9).toString('base64url');
const VIDEO_OFF = { R1_MEET_VIDEO_ENABLED: 'off', R1_MEET_MEDIA_REQUIRED: 'off' };
const NAMES = ['R1_MEET_TILE_GOVERNOR', 'R1_MEET_TILE_MAX_QUALITY', 'R1_MEET_RECALL_VARIANT'] as const;
const ALERTS = new Set<string>([R1_MEET_TILE_TUNING_INVALID, R1_MEET_RECALL_VARIANT_INVALID]);

/** Values a deploy could hold by mistake; none may fail anything, none may be logged. */
const GARBAGE = [
  'gentle-ish',
  'GENTLE!',
  'hold;rm -rf',
  '__proto__',
  'constructor',
  'toString',
  'web_8_core',
  'web-gpu',
  '0',
  '5',
  '-1',
  '2.5',
  '1e0',
  '01',
  '0x2',
  '\u0000gentle',
  'gentle\u0000',
  '​gentle',
  'gentle\u001b[31m',
  '²',
  '٣',
  'Z'.repeat(200_000),
];

const errors = (h: R1MeetHarness) => h.logs.filter((line) => line.level === 'error').map((line) => line.meta);
const creates = (h: R1MeetHarness) => h.requests.filter((request) => request.op === 'create');
const pageUrlOf = (body: unknown): string | undefined => (body as { output_media?: { camera?: { config?: { url?: string } } } })?.output_media?.camera?.config?.url;

/** The create bodies of one `ensureBot`, serialized (key order included), and its page URL. */
async function created(env: NodeJS.ProcessEnv, options: Omit<HarnessOptions, 'env'> = { config: { armAtCreate: true } }) {
  const h = createR1MeetHarness({ ...options, env });
  const booking = await h.createBooking();
  const result = await ensureBot(h.deps, booking.bookingId, h.meta());
  const bodies = creates(h).map((request) => JSON.stringify(request.body));
  const url = pageUrlOf(creates(h)[0]?.body);
  return { h, booking, result, bodies, url };
}

async function humanPresent(env: NodeJS.ProcessEnv): Promise<{ h: R1MeetHarness; booking: R1MeetBooking }> {
  let n = 0;
  const h = createR1MeetHarness({ random: (bytes) => Buffer.alloc(bytes, ++n), env });
  const booking = await h.createBooking();
  await ensureBot(h.deps, booking.bookingId, h.meta());
  const moved = await h.db.store.transition({
    bookingId: booking.bookingId,
    from: 'bot_scheduled',
    to: 'human_present',
    reason: 'eligible',
    nowIso: new Date(h.now()).toISOString(),
  });
  expect(moved.status).toBe('ok');
  h.requests.length = 0;
  h.logs.length = 0;
  return { h, booking: (await h.db.store.getBooking(booking.bookingId))! };
}

/** Every log line is closed metadata: only known keys and none of the switch values. */
function expectClosedLogs(h: R1MeetHarness, values: readonly string[]): void {
  const text = JSON.stringify(h.logs);
  for (const value of values) {
    const probe = value.trim().slice(0, 40);
    if (probe.length >= 3 && !/^\d+$/.test(probe)) expect(text, `logged ${JSON.stringify(probe)}`).not.toContain(probe);
  }
  for (const line of h.logs) {
    const category = (line.meta as { error_category?: unknown }).error_category;
    if (typeof category === 'string' && ALERTS.has(category)) expect(Object.keys(line.meta)).toEqual(['error_category']);
  }
}

describe('R1_MEET_TILE_GOVERNOR and R1_MEET_TILE_MAX_QUALITY, read', () => {
  it.each([
    [{}, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: '' }, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: '   ' }, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: 'hold' }, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: ' HOLD ' }, 'hold', null, false],
    [{ R1_MEET_TILE_GOVERNOR: 'gentle' }, 'gentle', null, false],
    [{ R1_MEET_TILE_GOVERNOR: '\tGentle\n' }, 'gentle', null, false],
    [{ R1_MEET_TILE_MAX_QUALITY: '' }, 'hold', null, false],
    [{ R1_MEET_TILE_MAX_QUALITY: '1' }, 'hold', 1, false],
    [{ R1_MEET_TILE_MAX_QUALITY: '2' }, 'hold', 2, false],
    [{ R1_MEET_TILE_MAX_QUALITY: ' 3 ' }, 'hold', 3, false],
    [{ R1_MEET_TILE_MAX_QUALITY: '4' }, 'hold', 4, false],
    [{ R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '2' }, 'gentle', 2, false],
    [{ R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '0' }, 'gentle', null, true],
    [{ R1_MEET_TILE_GOVERNOR: 'fast', R1_MEET_TILE_MAX_QUALITY: '3' }, 'hold', 3, true],
  ] as const)('%j -> %s, limit %s, invalid %s', (env, governor, maxQuality, invalid) => {
    expect(r1MeetTileTuning(env as NodeJS.ProcessEnv)).toEqual({ governor, maxQuality, invalid });
  });

  it.each(GARBAGE.map((value) => [value.length > 40 ? `${value.slice(0, 12)}... (${value.length})` : JSON.stringify(value), value] as const))(
    'garbage %s reads as the default, flagged invalid',
    (_label, value) => {
      expect(r1MeetTileTuning({ R1_MEET_TILE_GOVERNOR: value })).toEqual({ governor: 'hold', maxQuality: null, invalid: true });
      expect(r1MeetTileTuning({ R1_MEET_TILE_MAX_QUALITY: value })).toEqual({ governor: 'hold', maxQuality: null, invalid: true });
    },
  );

  it('values of the wrong type read as the default and never throw', () => {
    for (const value of [3, 0, true, false, [], ['gentle'], {}, { toString: () => 'gentle' }, Symbol('gentle'), 10n, () => 'gentle']) {
      expect(r1MeetTileTuning({ R1_MEET_TILE_GOVERNOR: value } as unknown as NodeJS.ProcessEnv).governor).toBe('hold');
      expect(r1MeetTileTuning({ R1_MEET_TILE_MAX_QUALITY: value } as unknown as NodeJS.ProcessEnv).maxQuality).toBeNull();
    }
    expect(r1MeetTileTuning({ R1_MEET_TILE_GOVERNOR: null, R1_MEET_TILE_MAX_QUALITY: null } as unknown as NodeJS.ProcessEnv)).toEqual({ governor: 'hold', maxQuality: null, invalid: false });
    expect(r1MeetTileTuning(null as unknown as NodeJS.ProcessEnv)).toEqual({ governor: 'hold', maxQuality: null, invalid: false });
    // A JSON-parsed map with an own `__proto__` key changes nothing.
    expect(r1MeetTileTuning(JSON.parse('{"__proto__":{"R1_MEET_TILE_GOVERNOR":"gentle"}}'))).toEqual({ governor: 'hold', maxQuality: null, invalid: false });
  });

  it('a 4 MB value is refused in well under a second', () => {
    const huge = `${' '.repeat(2_000_000)}gentle${'x'.repeat(2_000_000)}`;
    const began = performance.now();
    expect(r1MeetTileTuning({ R1_MEET_TILE_GOVERNOR: huge, R1_MEET_TILE_MAX_QUALITY: huge }).invalid).toBe(true);
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it('the answer is frozen: a caller cannot change what the next reader sees', () => {
    const tuning = r1MeetTileTuning({ R1_MEET_TILE_GOVERNOR: 'gentle' });
    expect(Object.isFrozen(tuning)).toBe(true);
  });
});

describe('R1_MEET_RECALL_VARIANT, read', () => {
  it.each([
    [undefined, 'web_4_core', false],
    ['', 'web_4_core', false],
    ['  ', 'web_4_core', false],
    ['web_4_core', 'web_4_core', false],
    ['web_gpu', 'web_gpu', false],
    [' WEB_GPU ', 'web_gpu', false],
    ['web', 'web', false],
  ] as const)('%j -> %s, invalid %s', (value, variant, invalid) => {
    expect(r1MeetRecallVariantSwitch(value === undefined ? {} : { R1_MEET_RECALL_VARIANT: value })).toEqual({ variant, invalid });
  });

  it('accepts exactly the Google Meet sizes in Recall\'s create-bot reference (web, web_4_core, web_gpu)', () => {
    const accepted = ['web', 'web_4_core', 'web_gpu', 'web_2_core', 'web_8_core', 'native', 'gpu', 'zoom', 'web_gpu_4'].filter(
      (value) => !r1MeetRecallVariantSwitch({ R1_MEET_RECALL_VARIANT: value }).invalid,
    );
    expect(accepted).toEqual(['web', 'web_4_core', 'web_gpu']);
    expect(R1_MEET_RECALL_VARIANT).toBe('web_4_core');
  });

  it.each(GARBAGE.map((value) => [value.length > 40 ? `${value.slice(0, 12)}... (${value.length})` : JSON.stringify(value), value] as const))(
    'garbage %s -> web_4_core, invalid',
    (_label, value) => {
      expect(r1MeetRecallVariantSwitch({ R1_MEET_RECALL_VARIANT: value })).toEqual({ variant: 'web_4_core', invalid: true });
    },
  );

  it('values of the wrong type -> web_4_core and never throw', () => {
    for (const value of [3, true, [], ['web_gpu'], {}, Symbol('web_gpu'), 1n]) {
      expect(r1MeetRecallVariantSwitch({ R1_MEET_RECALL_VARIANT: value } as unknown as NodeJS.ProcessEnv).variant).toBe('web_4_core');
    }
    expect(r1MeetRecallVariantSwitch(undefined)).toEqual({ variant: 'web_4_core', invalid: false });
    expect(r1MeetRecallVariantSwitch(null as unknown as NodeJS.ProcessEnv)).toEqual({ variant: 'web_4_core', invalid: false });
  });

  it('the body builder itself refuses an unknown size to web_4_core, never a failure', () => {
    const build = (variant: unknown) => buildR1MeetCreateBotRequest(
      'r1_dex_sales',
      { bookingId: fixtureId(), meetingUrl: MEET_URL, slotStart: '2030-01-01T12:00:00.000Z' },
      { realtimeWebhookUrl: REALTIME_URL, botNameOverride: null, googleLoginGroupId: null, outputMediaUrl: null, variant: variant as 'web' },
    );
    for (const variant of [undefined, null, 'WEB_GPU', 'web_8_core', '__proto__', 3, {}, ['web_gpu']]) {
      const result = build(variant);
      expect(result.ok, String(variant)).toBe(true);
      if (result.ok) expect(result.body.variant).toEqual({ google_meet: 'web_4_core' });
    }
    for (const variant of ['web', 'web_4_core', 'web_gpu'] as const) {
      const result = build(variant);
      if (!result.ok) throw new Error('the builder refused a documented size');
      expect(result.body.variant).toEqual({ google_meet: variant });
    }
  });
});

describe('the bridge page URL', () => {
  const today = `${BRIDGE_PAGE_URL}#t=${TICKET}`;

  it('the default tuning, in every spelling, adds nothing: today\'s URL byte for byte', () => {
    for (const tuning of [
      undefined,
      null,
      { governor: 'hold', maxQuality: null },
      r1MeetTileTuning({}),
      r1MeetTileTuning({ R1_MEET_TILE_GOVERNOR: 'nonsense', R1_MEET_TILE_MAX_QUALITY: '9' }),
    ] as const) {
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', tuning as never)).toBe(today);
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'classic', tuning as never)).toBe(`${today}&tile=classic`);
    }
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET)).toBe(today);
  });

  it('a malformed tuning object (not from the reader) adds nothing either', () => {
    for (const tuning of [
      { governor: 'GENTLE', maxQuality: 0 },
      { governor: 'Gentle ', maxQuality: 5 },
      { governor: 'hold', maxQuality: 2.5 },
      { governor: 'hold', maxQuality: Number.NaN },
      { governor: 'hold', maxQuality: '3' },
      { governor: 'hold', maxQuality: -1 },
      { governor: ['gentle'], maxQuality: [2] },
      {},
    ]) {
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', tuning as never), JSON.stringify(tuning)).toBe(today);
    }
  });

  it.each([
    [{ R1_MEET_TILE_GOVERNOR: 'gentle' }, '&gov=gentle'],
    [{ R1_MEET_TILE_MAX_QUALITY: '1' }, '&tmax=1'],
    [{ R1_MEET_TILE_MAX_QUALITY: '4' }, '&tmax=4'],
    [{ R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '3' }, '&gov=gentle&tmax=3'],
  ] as const)('%j: the keys go in the fragment after the ticket', (env, suffix) => {
    const url = r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow', r1MeetTileTuning(env))!;
    expect(url).toBe(`${today}${suffix}`);
    const parsed = new URL(url);
    expect(parsed.search).toBe('');
    expect(`${parsed.origin}${parsed.pathname}`).toBe(BRIDGE_PAGE_URL);
    expect(new URLSearchParams(parsed.hash.slice(1)).get('t')).toBe(TICKET);
    expect(new URLSearchParams(parsed.hash.slice(1)).getAll('t')).toEqual([TICKET]);
  });

  it('every page-URL and ticket check still refuses, whatever the tuning', () => {
    const gentle = r1MeetTileTuning({ R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '2' });
    for (const tile of ['glow', 'classic'] as const) {
      expect(r1MeetBridgePageUrl(`${BRIDGE_PAGE_URL}?x=1`, TICKET, tile, gentle)).toBeNull();
      expect(r1MeetBridgePageUrl(`${BRIDGE_PAGE_URL}#a`, TICKET, tile, gentle)).toBeNull();
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL.replace('https:', 'http:'), TICKET, tile, gentle)).toBeNull();
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, 'short', tile, gentle)).toBeNull();
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, `${TICKET}&gov=gentle`, tile, gentle)).toBeNull();
    }
  });
});

describe('at create: all three unset is today, byte for byte', () => {
  const DEFAULTS: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
    ['explicit defaults', { R1_MEET_TILE_GOVERNOR: 'hold', R1_MEET_RECALL_VARIANT: 'web_4_core' }],
    ['blanks', { R1_MEET_TILE_GOVERNOR: ' ', R1_MEET_TILE_MAX_QUALITY: '', R1_MEET_RECALL_VARIANT: '  ' }],
    ['upper case', { R1_MEET_TILE_GOVERNOR: 'HOLD', R1_MEET_RECALL_VARIANT: 'WEB_4_CORE' }],
  ];

  it.each([
    ['armed at create, video off', VIDEO_OFF, true],
    ['armed at create, video on', { R1_MEET_MEDIA_REQUIRED: 'off' }, true],
    ['not armed at create', VIDEO_OFF, false],
  ] as const)('%s', async (_label, base, armAtCreate) => {
    const options: Omit<HarnessOptions, 'env'> = armAtCreate ? { config: { armAtCreate: true } } : {};
    const unset = await created({ ...base }, options);
    expect(unset.result).toMatchObject({ code: 'bot_scheduled' });
    expect(unset.bodies).toHaveLength(1);
    const body = JSON.parse(unset.bodies[0]!) as Record<string, unknown>;
    expect(body.variant).toEqual({ google_meet: 'web_4_core' });
    if (armAtCreate) {
      // Exactly `<page>#t=<ticket>`: nothing after the ticket.
      expect(unset.url!.startsWith(`${BRIDGE_PAGE_URL}#t=`)).toBe(true);
      expect(unset.url!.slice(`${BRIDGE_PAGE_URL}#t=`.length)).toMatch(R1_MEET_TICKET_PATTERN);
    } else {
      expect(body.output_media).toBeUndefined();
    }
    expect(errors(unset.h)).toEqual([]);
    for (const [label, env] of DEFAULTS) {
      const same = await created({ ...base, ...env }, options);
      expect(same.bodies, label).toEqual(unset.bodies);
      expect(errors(same.h), label).toEqual([]);
    }
  });
});

describe('at create: the switches set', () => {
  it('gentle and a limit: only the page URL in the body changes, by the keys; the armed ticket is the page\'s', async () => {
    const unset = await created({ ...VIDEO_OFF });
    const tuned = await created({ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '3' });
    expect(tuned.url).toBe(`${unset.url}&gov=gentle&tmax=3`);
    expect(tuned.bodies[0]).toBe(unset.bodies[0]!.replace(unset.url!, `${unset.url}&gov=gentle&tmax=3`));
    const ticket = new URLSearchParams(tuned.url!.split('#')[1]).get('t')!;
    expect(ticket).toMatch(R1_MEET_TICKET_PATTERN);
    expect(tuned.h.db.booking(tuned.booking.bookingId)!.ticket_digest).toBe(r1MeetTicketDigest(ticket, BRIDGE_SOURCE));
    expect(errors(tuned.h)).toEqual([]);
  });

  it('with the classic tile the keys follow the tile marker (the classic page has no governor to tune)', async () => {
    const unset = await created({ ...VIDEO_OFF });
    const classic = await created({ ...VIDEO_OFF, R1_MEET_TILE: 'classic', R1_MEET_TILE_GOVERNOR: 'gentle', R1_MEET_TILE_MAX_QUALITY: '1' });
    expect(classic.url).toBe(`${unset.url}&tile=classic&gov=gentle&tmax=1`);
    expect(errors(classic.h)).toEqual([]);
  });

  it.each(['web_gpu', 'web'] as const)('%s: only `variant` changes in the body', async (variant) => {
    const unset = await created({ ...VIDEO_OFF });
    const sized = await created({ ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: variant });
    expect(sized.result).toMatchObject({ code: 'bot_scheduled' });
    expect(JSON.parse(sized.bodies[0]!).variant).toEqual({ google_meet: variant });
    expect(sized.bodies[0]).toBe(unset.bodies[0]!.replace('"google_meet":"web_4_core"', `"google_meet":"${variant}"`));
    expect(errors(sized.h)).toEqual([]);
  });

  it('the size reaches the refused-body fallback create too (video on, Recall refuses the first body)', async () => {
    for (const variant of [undefined, 'web_gpu'] as const) {
      const env = { R1_MEET_MEDIA_REQUIRED: 'off', ...(variant ? { R1_MEET_RECALL_VARIANT: variant } : {}) };
      const h = createR1MeetHarness({ config: { armAtCreate: true }, env });
      const booking = await h.createBooking();
      h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
      await expect(ensureBot(h.deps, booking.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
      expect(creates(h)).toHaveLength(2);
      for (const request of creates(h)) {
        expect((request.body as { variant: unknown }).variant).toEqual({ google_meet: variant ?? 'web_4_core' });
      }
      expect(errors(h).filter((meta) => ALERTS.has(String(meta.error_category)))).toEqual([]);
    }
  });

  it('a public booking takes the same size and the same page keys', async () => {
    const h = createR1MeetHarness({
      config: { armAtCreate: true },
      env: { ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'web_gpu', R1_MEET_TILE_GOVERNOR: 'gentle' },
    });
    const booking = h.createPublicBooking();
    await expect(ensureBot(h.deps, booking.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    const body = creates(h)[0]!.body as { variant: unknown };
    expect(body.variant).toEqual({ google_meet: 'web_gpu' });
    expect(pageUrlOf(body)).toMatch(/#t=[A-Za-z0-9_-]+&gov=gentle$/);
  });
});

describe('bad values: the default, one closed alert, a bot all the same', () => {
  it.each(GARBAGE.map((value) => [value.length > 40 ? `${value.slice(0, 12)}... (${value.length})` : JSON.stringify(value), value] as const))(
    'all three set to %s',
    async (_label, value) => {
      const unset = await created({ ...VIDEO_OFF });
      const bad = await created({ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: value, R1_MEET_TILE_MAX_QUALITY: value, R1_MEET_RECALL_VARIANT: value });
      expect(bad.result).toMatchObject({ code: 'bot_scheduled' });
      // Today's body exactly, apart from the freshly minted ticket.
      expect(bad.bodies[0]!.replace(bad.url!, 'URL')).toBe(unset.bodies[0]!.replace(unset.url!, 'URL'));
      expect(bad.url).toMatch(new RegExp(`^${BRIDGE_PAGE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}#t=[A-Za-z0-9_-]+$`));
      // One alert for the tile tuning, one for the size: closed categories, nothing else.
      expect(errors(bad.h)).toEqual([{ error_category: R1_MEET_TILE_TUNING_INVALID }, { error_category: R1_MEET_RECALL_VARIANT_INVALID }]);
      expectClosedLogs(bad.h, [value]);
    },
  );

  it('a bad size with the refused-body fallback: two creates, still one size alert, both web_4_core', async () => {
    const h = createR1MeetHarness({ config: { armAtCreate: true }, env: { R1_MEET_MEDIA_REQUIRED: 'off', R1_MEET_RECALL_VARIANT: 'web_9000' } });
    const booking = await h.createBooking();
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    await expect(ensureBot(h.deps, booking.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h)).toHaveLength(2);
    for (const request of creates(h)) expect((request.body as { variant: unknown }).variant).toEqual({ google_meet: 'web_4_core' });
    expect(errors(h).filter((meta) => meta.error_category === R1_MEET_RECALL_VARIANT_INVALID)).toHaveLength(1);
    expectClosedLogs(h, ['web_9000']);
  });

  it('a bad tuning is read only when a page goes into the body: no alert when the bot is not armed at create', async () => {
    const plain = await created({ ...VIDEO_OFF }, {});
    const bad = await created({ ...VIDEO_OFF, R1_MEET_TILE_GOVERNOR: 'warp', R1_MEET_TILE_MAX_QUALITY: '7' }, {});
    expect(bad.bodies).toEqual(plain.bodies);
    expect(errors(bad.h)).toEqual([]);
  });

  it('a second run for the same booking (a retry) alerts again once, never more', async () => {
    const h = createR1MeetHarness({ config: { armAtCreate: true }, env: { ...VIDEO_OFF, R1_MEET_RECALL_VARIANT: 'large' } });
    const booking = await h.createBooking();
    h.intercept('create', { status: 503 });
    await ensureBot(h.deps, booking.bookingId, h.meta());
    await ensureBot(h.deps, booking.bookingId, h.meta({ attempts: 2 }));
    expect(errors(h).filter((meta) => meta.error_category === R1_MEET_RECALL_VARIANT_INVALID)).toHaveLength(2);
    expect(h.db.booking(booking.bookingId)!.status).toBe('bot_scheduled');
  });
});

describe('the human-present arm', () => {
  const outputMedia = (h: R1MeetHarness) => h.requests.filter((request) => request.op === 'output_media');
  const armTicket = Buffer.alloc(32, 1).toString('base64url');

  it.each([
    ['unset', {}, '', []],
    ['explicit defaults', { R1_MEET_TILE_GOVERNOR: 'hold', R1_MEET_TILE_MAX_QUALITY: ' ' }, '', []],
    ['gentle', { R1_MEET_TILE_GOVERNOR: 'gentle' }, '&gov=gentle', []],
    ['limit 4', { R1_MEET_TILE_MAX_QUALITY: '4' }, '&tmax=4', []],
    ['classic and gentle', { R1_MEET_TILE: 'classic', R1_MEET_TILE_GOVERNOR: 'gentle' }, '&tile=classic&gov=gentle', []],
    ['malformed', { R1_MEET_TILE_GOVERNOR: 'turbo', R1_MEET_TILE_MAX_QUALITY: '1.5' }, '', [{ error_category: R1_MEET_TILE_TUNING_INVALID }]],
    ['malformed tile switch and tuning', { R1_MEET_TILE: 'neon', R1_MEET_TILE_GOVERNOR: 'turbo' }, '&tile=classic', [{ error_category: R1_MEET_TILE_SWITCH_INVALID }, { error_category: R1_MEET_TILE_TUNING_INVALID }]],
    // The arm creates no bot: the size is not read there, so a bad size raises nothing.
    ['a bad size', { R1_MEET_RECALL_VARIANT: 'huge' }, '', []],
  ] as const)('%s', async (_label, env, suffix, alerts) => {
    const { h, booking } = await humanPresent({ ...VIDEO_OFF, ...env });
    await expect(armBridge(h.deps, booking, h.meta())).resolves.toMatchObject({ code: 'armed' });
    const url = pageUrlOf(outputMedia(h)[0]!.body) ?? (outputMedia(h)[0]!.body as { camera: { config: { url: string } } }).camera.config.url;
    expect(url).toBe(`${BRIDGE_PAGE_URL}#t=${armTicket}${suffix}`);
    expect(errors(h)).toEqual(alerts);
    expectClosedLogs(h, ['turbo', 'neon', 'huge']);
    expect(JSON.stringify(h.logs)).not.toContain(armTicket);
  });
});

describe('the environment contract: treated as R1_MEET_TILE is', () => {
  const api = fileURLToPath(new URL('../../', import.meta.url));
  const schema = readFileSync(join(api, '..', '..', 'config', 'environment.schema.json'), 'utf8');
  const example = readFileSync(join(api, '.env.example'), 'utf8').replace(/\r\n/g, '\n');

  /** Every non-test source file under app/api/src. */
  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      if (name === '__tests__' || name === 'node_modules') continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) out.push(...sources(path));
      else if (/\.(ts|mts|js)$/.test(name) && !/\.test\./.test(name)) out.push(path);
    }
    return out;
  }

  it('neither R1_MEET_TILE nor the three new names are declared in the schema or set in .env.example', () => {
    for (const name of ['R1_MEET_TILE', ...NAMES]) {
      expect(schema, name).not.toContain(`"${name}"`);
      expect(example, name).not.toMatch(new RegExp(`^${name}=`, 'm'));
    }
  });

  it('the three names are documented in .env.example, as comments', () => {
    for (const name of NAMES) expect(example).toMatch(new RegExp(`^#.*\\b${name}\\b`, 'm'));
  });

  it('no runtime file reads them through process.env (which the contract script would require in the schema)', () => {
    const files = sources(join(api, 'src'));
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const name of ['R1_MEET_TILE', ...NAMES]) {
        expect(text, file).not.toMatch(new RegExp(`(?:process\\.env|import\\.meta\\.env)\\.${name}\\b`));
      }
    }
  });
});
