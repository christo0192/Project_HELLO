/**
 * The Meet camera tile switch (2026-12-03): `R1_MEET_TILE` on the API (tile-config.ts). Unset, blank
 * or `glow` keeps the bridge page URL, and so the Recall create body, byte for byte what it was;
 * `classic` adds `&tile=classic` inside the fragment; anything else is classic with one closed alert.
 * Through the REAL Recall client over the offline fake, at create and in the human-present arm.
 */

import { describe, expect, it } from 'vitest';
import { armBridge } from '../lib/r1/meet/arm.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import type { R1MeetBooking } from '../lib/r1/meet/runtime-store.js';
import { R1_MEET_TICKET_PATTERN, r1MeetBridgePageUrl, r1MeetTicketDigest } from '../lib/r1/meet/ticket.js';
import { R1_MEET_TILE_SWITCH_INVALID, r1MeetTileSwitch } from '../lib/r1/meet/tile-config.js';
import { BRIDGE_PAGE_URL, BRIDGE_SOURCE, createR1MeetHarness, type HarnessOptions, type R1MeetHarness } from './support/r1-meet-harness.js';

const TICKET = Buffer.alloc(32, 7).toString('base64url');
const VIDEO_OFF = { R1_MEET_VIDEO_ENABLED: 'off' };

const errors = (h: R1MeetHarness) => h.logs.filter((line) => line.level === 'error').map((line) => line.meta);
const createBody = (h: R1MeetHarness) => h.requests.find((request) => request.op === 'create')!.body as Record<string, any>;
const pageUrlOf = (body: Record<string, any>) => body.camera?.config?.url ?? body.output_media.camera.config.url;

/** The exact serialized create body (key order included) at create, for an env. */
async function createdWith(env: NodeJS.ProcessEnv): Promise<{ h: R1MeetHarness; serialized: string; url: string; id: string }> {
  const h = createR1MeetHarness({ config: { armAtCreate: true }, env });
  const created = await h.createBooking();
  await expect(ensureBot(h.deps, created.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
  const body = createBody(h);
  return { h, serialized: JSON.stringify(body), url: pageUrlOf(body) as string, id: created.bookingId };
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

describe('the switch', () => {
  it.each([
    [undefined, 'glow', false],
    ['', 'glow', false],
    ['   ', 'glow', false],
    ['glow', 'glow', false],
    [' GLOW ', 'glow', false],
    ['classic', 'classic', false],
    [' Classic ', 'classic', false],
    ['classical', 'classic', true],
    ['off', 'classic', true],
    ['0', 'classic', true],
    ['new', 'classic', true],
  ])('%j -> %s, invalid %s', (value, tile, invalid) => {
    expect(r1MeetTileSwitch(value === undefined ? {} : { R1_MEET_TILE: value })).toEqual({ tile, invalid });
  });

  it('never throws on a strange environment', () => {
    expect(r1MeetTileSwitch({ R1_MEET_TILE: 3 as unknown as string })).toEqual({ tile: 'classic', invalid: true });
    expect(r1MeetTileSwitch(undefined as unknown as NodeJS.ProcessEnv).tile).toBe('glow');
  });
});

describe('the page URL', () => {
  it('glow (the default) is exactly the URL before this switch; classic adds the marker in the fragment', () => {
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET)).toBe(`${BRIDGE_PAGE_URL}#t=${TICKET}`);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'glow')).toBe(`${BRIDGE_PAGE_URL}#t=${TICKET}`);
    expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'classic')).toBe(`${BRIDGE_PAGE_URL}#t=${TICKET}&tile=classic`);
    const url = new URL(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, TICKET, 'classic')!);
    expect(url.search).toBe('');
    expect(new URLSearchParams(url.hash.slice(1)).get('t')).toBe(TICKET);
  });

  it('keeps every validation rule: a bad page URL or ticket is refused whatever the tile', () => {
    for (const tile of ['glow', 'classic'] as const) {
      expect(r1MeetBridgePageUrl(`${BRIDGE_PAGE_URL}?x=1`, TICKET, tile)).toBeNull();
      expect(r1MeetBridgePageUrl(`${BRIDGE_PAGE_URL}#a`, TICKET, tile)).toBeNull();
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL.replace('https:', 'http:'), TICKET, tile)).toBeNull();
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, 'short', tile)).toBeNull();
      expect(r1MeetBridgePageUrl(BRIDGE_PAGE_URL, `${TICKET}&tile=x`, tile)).toBeNull();
    }
  });
});

describe('at create', () => {
  it('unset: the create body is byte for byte the body of R1_MEET_TILE=glow and of a blank value, with no alert', async () => {
    const unset = await createdWith({ ...VIDEO_OFF });
    const glow = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE: 'glow' });
    const blank = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE: ' ' });
    expect(glow.serialized).toBe(unset.serialized);
    expect(blank.serialized).toBe(unset.serialized);
    expect(unset.url).toMatch(new RegExp(`^${BRIDGE_PAGE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}#t=[A-Za-z0-9_-]+$`));
    expect(unset.url.slice(`${BRIDGE_PAGE_URL}#t=`.length)).toMatch(R1_MEET_TICKET_PATTERN);
    for (const run of [unset, glow, blank]) expect(errors(run.h)).toEqual([]);
  });

  it('classic: the same body with the marker after the ticket, nothing else changed, no alert', async () => {
    const unset = await createdWith({ ...VIDEO_OFF });
    const classic = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE: 'classic' });
    expect(classic.url).toBe(`${unset.url}&tile=classic`);
    expect(classic.serialized).toBe(unset.serialized.replace(unset.url, `${unset.url}&tile=classic`));
    expect(errors(classic.h)).toEqual([]);
    // The armed ticket is the one the page carries.
    const ticket = new URLSearchParams(classic.url.split('#')[1]).get('t')!;
    expect(ticket).toMatch(R1_MEET_TICKET_PATTERN);
    expect(classic.h.db.booking(classic.id)!.ticket_digest).toBe(r1MeetTicketDigest(ticket, BRIDGE_SOURCE));
  });

  it('a malformed value: classic (the proven tile) with ONE closed alert; the value is never logged', async () => {
    const unset = await createdWith({ ...VIDEO_OFF });
    const bad = await createdWith({ ...VIDEO_OFF, R1_MEET_TILE: 'sparkly-v2' });
    expect(bad.url).toBe(`${unset.url}&tile=classic`);
    expect(errors(bad.h)).toEqual([{ error_category: R1_MEET_TILE_SWITCH_INVALID }]);
    expect(JSON.stringify(bad.h.logs)).not.toContain('sparkly');
  });

  it('is not read when no page goes into the body (arm at create off): no alert, body unchanged', async () => {
    const plain = createR1MeetHarness({ env: { ...VIDEO_OFF } });
    const bad = createR1MeetHarness({ env: { ...VIDEO_OFF, R1_MEET_TILE: 'sparkly' } });
    for (const h of [plain, bad]) {
      const created = await h.createBooking();
      await ensureBot(h.deps, created.bookingId, h.meta());
    }
    expect(createBody(plain).output_media).toBeUndefined();
    expect(JSON.stringify(createBody(bad))).toBe(JSON.stringify(createBody(plain)));
    expect(errors(bad)).toEqual([]);
  });
});

describe('the human-present arm', () => {
  const outputMedia = (h: R1MeetHarness) => h.requests.filter((request) => request.op === 'output_media');

  it('unset: today\'s page URL; classic: the marker; malformed: classic and one alert', async () => {
    const cases: Array<[NodeJS.ProcessEnv, string, unknown[]]> = [
      [{ ...VIDEO_OFF }, '', []],
      [{ ...VIDEO_OFF, R1_MEET_TILE: 'classic' }, '&tile=classic', []],
      [{ ...VIDEO_OFF, R1_MEET_TILE: 'nope' }, '&tile=classic', [{ error_category: R1_MEET_TILE_SWITCH_INVALID }]],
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
