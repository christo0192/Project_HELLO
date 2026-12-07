/**
 * Shared steps for the R1 candidate specs (checks and screenshots).
 *
 * Roles and accessible names only, like fixtures/flows.ts: the page may restyle
 * every element, but a heading must stay a heading and a button must keep its
 * name. Each helper leaves the page in the state its name describes.
 */

import type { Page, TestInfo } from '@playwright/test';
import { expect, type R1Harness } from './candidate-harness';
import { horizontalOverflow } from './layout';
import {
  R1_ATTEMPT_TOKEN,
  R1_FRESH_ATTEMPT_TOKEN,
  R1_LINK_TOKEN,
  R1_MEET_RESUME_TOKEN,
  R1_MEET_TICKET,
  R1_MEET_TILE_REPORT_KEYS,
  R1_MEET_TILE_GOVERNOR_KEYS,
  R1_MEET_TILE_AUDIO_KEYS,
} from './r1-candidate-api';

export const TOKEN_HASH = `#${R1_LINK_TOKEN}`;
/** The fragment the Recall bot's Output Media URL carries to the Meet bridge (contract section 9 item 2). */
export const MEET_TICKET_HASH = `#t=${R1_MEET_TICKET}`;
export const MEET_BRIDGE_PATH = '/candidate/r1/meet';
export const NONCE_KEY = 'r1.attempt.nonce';

/**
 * The rejoin nonce the page holds for this tab, or null. It is stored as
 * `{"l": <short digest of the link>, "n": <nonce>}`, so tests read the nonce out of it.
 */
export async function storedNonce(page: Page): Promise<string | null> {
  const raw = await page.evaluate((key) => window.sessionStorage.getItem(key), NONCE_KEY);
  return raw === null ? null : (JSON.parse(raw) as { n: string }).n;
}

/** The stored entry as the page wrote it, for tests that check what is (not) in storage. */
export async function storedNonceRaw(page: Page): Promise<string | null> {
  return page.evaluate((key) => window.sessionStorage.getItem(key), NONCE_KEY);
}

export function heading(page: Page, name: string | RegExp) {
  return page.getByRole('heading', { level: 1, name });
}

export async function openLink(r1: R1Harness, hash: string = TOKEN_HASH): Promise<void> {
  await r1.page.goto(`/candidate/r1${hash}`);
}

/** Tick every purpose on the notice and agree. */
export async function agree(page: Page): Promise<void> {
  // The notice renders once the template has loaded; `.all()` does not wait.
  await expect(page.getByRole('checkbox')).toHaveCount(4);
  for (const box of await page.getByRole('checkbox').all()) await box.check();
  await page.getByRole('button', { name: 'I agree and continue' }).click();
}

/** Landing -> device check -> a passed check, ready to continue. */
export async function passDeviceCheck(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Check my camera and microphone' }).click();
  await page.getByRole('button', { name: /Test camera, microphone and connection/ }).click();
  await expect(page.getByRole('button', { name: 'Continue to interview' })).toBeVisible({ timeout: 25_000 });
}

/** Consent already on file: straight from the link to the live view. */
export async function reachLive(r1: R1Harness): Promise<void> {
  r1.state.consentRequired = false;
  await openLink(r1);
  await expect(heading(r1.page, 'Video interview')).toBeVisible();
  await passDeviceCheck(r1.page);
  await r1.page.getByRole('button', { name: 'Continue to interview' }).click();
  await expect(r1.page.getByRole('region', { name: 'Live video interview' })).toBeVisible();
}

export async function expectMobileFits(page: Page, testInfo: TestInfo): Promise<void> {
  if (testInfo.project.name !== 'mobile') return;
  expect(await horizontalOverflow(page), 'the page must not scroll sideways at 390 px').toEqual({
    overflowPx: 0,
    offenders: [],
  });
}

/** What a candidate's browser must never do, asserted on every flow. */
export function expectCandidateHygiene(r1: R1Harness): void {
  expect(
    r1.calls.filter((call) => call.hasAuthorization).map((call) => `${call.method} ${call.url}`),
    'candidate requests must carry no Authorization header',
  ).toEqual([]);
  expect(
    r1.calls.filter(
      (call) =>
        call.url.includes(R1_LINK_TOKEN)
        || call.url.includes(R1_ATTEMPT_TOKEN)
        || call.url.includes(R1_FRESH_ATTEMPT_TOKEN),
    ),
    'a token must never appear in a URL',
  ).toEqual([]);
  expect(
    r1.calls.filter((call) => !new URL(call.url).pathname.startsWith('/api/r1/')),
    'a candidate calls only R1 routes',
  ).toEqual([]);
  expect(
    r1.calls.filter((call) => /complete|recording|upload|invite|exchange-legacy|livekit/.test(new URL(call.url).pathname)),
    'no completion, recording, upload or legacy call',
  ).toEqual([]);
}

/** Open the Meet bridge as the Recall bot's headless Chrome does: the ticket in the fragment. */
export async function openBridge(r1: R1Harness, hash: string = MEET_TICKET_HASH): Promise<void> {
  await r1.page.goto(`${MEET_BRIDGE_PATH}${hash}`);
}

/**
 * The Meet bridge tile, whose `data-state` and `data-reason` name where the bridge is: the glow
 * tile by default, the classic one by the `R1_MEET_TILE` switch or on a fallback.
 */
export function meetTile(page: Page) {
  return page.locator('section[data-state]');
}

/**
 * What the Meet bridge must never do, asserted on every bridge flow: send a credential header,
 * put the ticket (or the resume token) in a URL or the page, call anything but its one exchange,
 * or leave the address anything but the bare bridge path.
 */
export async function expectBridgeHygiene(r1: R1Harness): Promise<void> {
  expect(
    r1.calls.filter((call) => call.hasAuthorization).map((call) => `${call.method} ${call.url}`),
    'bridge requests must carry no Authorization header',
  ).toEqual([]);
  expect(
    r1.calls.filter((call) => call.url.includes(R1_MEET_TICKET) || call.url.includes(R1_MEET_RESUME_TOKEN)),
    'the ticket and the resume token must never appear in a URL',
  ).toEqual([]);
  const allowed = ['POST /api/r1/meet/exchange', 'POST /api/r1/meet/tile-report'];
  expect(
    r1.calls.filter((call) => !allowed.includes(`${call.method} ${new URL(call.url).pathname}`)),
    'the bridge calls nothing but its ticket exchange and its tile health report',
  ).toEqual([]);
  expectTileReportsClosed(r1);
  const markup = await r1.page.evaluate(() => document.body.innerHTML);
  for (const secret of [R1_MEET_TICKET, R1_MEET_RESUME_TOKEN, 'e2e-meet-room-token']) {
    expect(markup.includes(secret), `${secret} must not be in the page`).toBe(false);
  }
  const address = new URL(r1.page.url());
  expect(
    { path: address.pathname, query: address.search, fragment: address.hash },
    'the address is the bare bridge path, the ticket stripped',
  ).toEqual({ path: MEET_BRIDGE_PATH, query: '', fragment: '' });
}

/**
 * Every tile health report the bridge sent carries the ticket and the closed report keys only, each
 * value a closed word, a bounded integer or null: nothing the interviewer said, no id, no URL.
 */
export function expectTileReportsClosed(r1: R1Harness): void {
  const words = new Set([
    'glow', 'classic', 'meter', 'reported', 'idle', 'connecting', 'live', 'ended', 'unavailable',
    'chunk_load', 'canvas_unsupported', 'wasm_load', 'riv_load', 'riv_shape', 'load_timeout',
    'frame_error', 'frame_stall', 'render_error',
  ]);
  for (const body of bodiesOf(r1, '/api/r1/meet/tile-report')) {
    const { governor, audio, ...rest } = body ?? {};
    expect(Object.keys(rest).sort(), 'tile report keys').toEqual(['ticket', ...R1_MEET_TILE_REPORT_KEYS].sort());
    for (const [key, value] of Object.entries(rest)) {
      if (key === 'ticket') {
        expect(value).toBe(R1_MEET_TICKET);
      } else if (typeof value === 'string') {
        expect(words.has(value), `${key}=${value}`).toBe(true);
      } else if (value !== null) {
        expect(Number.isInteger(value), `${key} is an integer`).toBe(true);
      }
    }
    // The optional governor section (2026-12-07): its exact keys, bounded integers and two words.
    if (body && 'governor' in body) {
      expect(governor && typeof governor === 'object', 'governor is an object').toBe(true);
      const section = governor as Record<string, unknown>;
      expect(Object.keys(section).sort(), 'governor keys').toEqual([...R1_MEET_TILE_GOVERNOR_KEYS].sort());
      for (const [key, value] of Object.entries(section)) {
        if (typeof value === 'string') expect(['cost', 'interval'], `governor.${key}=${value}`).toContain(value);
        else if (value !== null) expect(Number.isInteger(value), `governor.${key} is an integer`).toBe(true);
      }
    }
    // The optional audio section (2026-12-07, 0161): its exact keys, bounded integers or null only.
    if (body && 'audio' in body) {
      expect(audio && typeof audio === 'object', 'audio is an object').toBe(true);
      const section = audio as Record<string, unknown>;
      expect(Object.keys(section).sort(), 'audio keys').toEqual([...R1_MEET_TILE_AUDIO_KEYS].sort());
      for (const [key, value] of Object.entries(section)) {
        if (value !== null) expect(Number.isInteger(value) && (value as number) >= 0, `audio.${key} is an integer`).toBe(true);
      }
    }
  }
}

export function bodiesOf(r1: R1Harness, path: string): Array<Record<string, unknown> | null> {
  return r1.state.requests.filter((request) => request.path === path).map((request) => request.body);
}

/** The window sizes the live view must fit: three laptop/desktop sizes and a phone. */
export const LIVE_DESKTOP_SIZES = [
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
] as const;

/**
 * The windows a candidate really has. A browser window is the screen minus the taskbar and the
 * browser's own bars, so these are NOT screen sizes: a 1080p laptop at Windows' default 150%
 * scaling gives about 1280x584, a 1366x768 laptop about 1366x632, a 1080p screen at 125% about
 * 1536x728. The live view must hold every state in them without cutting anything off.
 */
export const REALISTIC_WINDOWS = [
  { width: 1280, height: 584 },
  { width: 1366, height: 632 },
  { width: 1536, height: 728 },
] as const;

/**
 * Every window the "every state fits" check runs in: the realistic ones, plus the screen sizes the
 * first cut was proven at (where the camera was already being crushed, 1280x720 and 1366x768) and
 * the shortest window of the old two-column rule (1100x600). Then the corners of the fill layout:
 * its narrowest width (860x600), a narrow short window (900x584), a short wide one (1100x500, where
 * the controls fell out of the card) and tall ones whose big aura needs the stage's whole width
 * (860x1180, 1024x1366: the aura spilled out of the card and pushed the camera under it).
 */
export const FIT_WINDOWS = [
  ...REALISTIC_WINDOWS,
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
  { width: 1100, height: 600 },
  { width: 860, height: 600 },
  { width: 900, height: 584 },
  { width: 1100, height: 500 },
  { width: 1024, height: 768 },
  { width: 860, height: 1180 },
  { width: 1024, height: 1366 },
] as const;

/**
 * Windows too narrow (under 860 px) for the two-column fill layout: a half-snapped window, a small
 * browser, a tablet held upright. They get the one-column layout, where the page scrolls and every
 * control is reachable. 800x560 and 800x600 are where the two-column layout cut things off.
 */
export const NARROW_WINDOWS = [
  { width: 800, height: 560 },
  { width: 800, height: 600 },
  { width: 859, height: 700 },
  { width: 820, height: 1180 },
] as const;

/** The learner the interviewer publishes in the e2e role-play. */
export const LEARNER_NAME = 'Meera Iyer';

const LONG_CAPTION =
  'Honestly I am not sure yet, the price feels high for me right now and I would need to talk it over at home first.';

/**
 * Consent already on file, straight to the live view, with an interview that has run for a
 * while: `count` finished caption lines (the last ten in the role-play, so the scenario card and
 * the role-play clock are on screen too). Leaves the page in the role-play with the newest line at
 * the end of the log.
 */
export async function reachLiveWithConversation(r1: R1Harness, count = 40): Promise<void> {
  await reachLive(r1);
  await r1.mock.joinAgent();
  await r1.mock.setPhase('icebreaker');
  for (let index = 1; index <= count; index += 1) {
    if (index === count - 9) {
      await r1.mock.setAgentAttributes({ phase: 'roleplay', leadname: LEARNER_NAME, rpleft: '600' });
    }
    await r1.mock.caption(`c${index}`, `Line ${index}. ${LONG_CAPTION}`, true);
  }
  await expect(r1.page.locator('.candidate-caption', { hasText: `Line ${count}.` })).toBeAttached();
  await expect(r1.page.getByRole('region', { name: 'Your mock call' })).toBeVisible();
  await expect(r1.page.getByRole('timer')).toHaveText('Mock call · 10 min left');
}

/**
 * From a role-play in progress back to the briefing, as the worker would write it: the clock is
 * cleared and the interviewer waits for "ready". The button and the full scenario card are on screen.
 */
export async function backToBriefing(r1: R1Harness): Promise<void> {
  await r1.mock.setAgentAttributes({ phase: 'transition', rpleft: '', awaiting: 'ready' });
  await expect(r1.page.getByRole('button', { name: "I'm ready" })).toBeVisible();
  await expect(r1.page.getByRole('timer')).toHaveCount(0);
  await expect(r1.page.getByText('Your goal:')).toBeVisible();
}

/**
 * Consent already on file, straight to the role-play briefing: the interviewer has said the
 * learner's name and is waiting for "ready" (`phase=transition`, `leadname`, `awaiting=ready`, all
 * in one write like the worker's). The scenario card and the "I'm ready" button are on screen.
 */
export async function reachBriefing(r1: R1Harness): Promise<void> {
  await reachLive(r1);
  await r1.mock.joinAgent();
  await r1.mock.setPhase('icebreaker');
  await r1.mock.caption('b1', 'Thank you. We will now move to the role-play.', true);
  await r1.mock.setAgentAttributes({ phase: 'transition', leadname: LEARNER_NAME, awaiting: 'ready' });
  await expect(r1.page.getByRole('region', { name: 'Your mock call' })).toBeVisible();
  await expect(r1.page.getByRole('button', { name: "I'm ready" })).toBeVisible();
}
