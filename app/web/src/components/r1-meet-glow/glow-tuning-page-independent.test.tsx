/**
 * Independent page-level tests: the Meet bridge page with the governor tuning in its fragment.
 * The classic tile ignores the tuning; the tuning is read before the ticket is stripped (StrictMode
 * too); a hostile fragment never breaks the page or changes the ticket it exchanges; `gov` hidden in
 * the ticket value is no setting. The engine (Rive, canvases) is a fake that records what it was given.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  meetExchange: vi.fn(),
  otherApi: {
    status: vi.fn(),
    consentTemplate: vi.fn(),
    submitConsent: vi.fn(),
    withdrawConsent: vi.fn(),
    preflight: vi.fn(),
    createAttempt: vi.fn(),
    exchange: vi.fn(),
    ready: vi.fn(),
    meetTileReport: vi.fn(),
  },
  captureMeetAudio: vi.fn(),
  /** Where the address bar was each time the exchange was called. */
  seenAt: [] as string[],
}));

const glow = vi.hoisted(() => ({
  starts: [] as Array<Record<string, unknown> & { onReady: () => void; onFail: (reason: string) => void }>,
  fail: null as string | null,
}));
vi.mock('./glow-engine', () => ({
  startR1MeetGlowEngine: vi.fn((deps: Record<string, unknown> & { onReady: () => void; onFail: (reason: string) => void }) => {
    glow.starts.push(deps);
    if (glow.fail) {
      const reason = glow.fail;
      queueMicrotask(() => deps.onFail(reason));
    } else {
      deps.onReady();
    }
    return { stop: () => undefined };
  }),
}));
vi.mock('../../lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn() } } }));
vi.mock('../../lib/r1/r1-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/r1/r1-api')>()),
  r1Api: { ...h.otherApi, meetExchange: h.meetExchange },
}));
vi.mock('../../lib/r1/r1-meet-room', () => ({
  captureMeetAudio: h.captureMeetAudio,
  createR1MeetRoom: vi.fn(() => ({ connect: vi.fn(async () => undefined), dispose: vi.fn() })),
}));

import { R1_MEET_TILE_COPY } from '../candidate-r1/r1-meet-copy';
import { R1MeetBridgePage } from '../../pages/R1MeetBridgePage';

const TICKET = 'meet-ticket-not-a-secret-0123456789abcdef';
const GRANT = { status: 'ready', url: 'wss://lk.invalid', livekit_token: 'room-token', expires_at: null };

function openPage(hash: string, strict = false) {
  window.history.replaceState(null, '', `/candidate/r1/meet${hash}`);
  return render(strict ? <StrictMode><R1MeetBridgePage /></StrictMode> : <R1MeetBridgePage />);
}
const findH1 = (name: string) => screen.findByRole('heading', { level: 1, name });
async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 3; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.seenAt.length = 0;
  glow.starts.length = 0;
  glow.fail = null;
  h.captureMeetAudio.mockResolvedValue({ stop: vi.fn() });
  h.meetExchange.mockImplementation(async () => {
    h.seenAt.push(window.location.pathname + window.location.search + window.location.hash);
    return GRANT;
  });
  vi.stubGlobal('RTCPeerConnection', function RTCPeerConnection() {});
  Object.defineProperty(window.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn() } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window.navigator as { mediaDevices?: unknown }).mediaDevices;
  window.history.replaceState(null, '', '/');
});

/** The page went live with this ticket, from a bare address bar. */
function expectExchangedFromBareUrl(): void {
  expect(h.meetExchange).toHaveBeenCalled();
  for (const call of h.meetExchange.mock.calls) expect(call[0]).toBe(TICKET);
  for (const at of h.seenAt) expect(at).toBe('/candidate/r1/meet');
  expect(window.location.hash).toBe('');
}

describe('the classic tile ignores the tuning', () => {
  it.each([false, true])('classic with gentle and a limit (StrictMode %s): classic tile, no engine', async (strict) => {
    openPage(`#t=${TICKET}&tile=classic&gov=gentle&tmax=2`, strict);
    await findH1(R1_MEET_TILE_COPY.live.title);
    await settle();
    expect(document.querySelector('section.r1-meet-tile')).not.toBeNull();
    expect(document.querySelector('[data-tile="glow"]')).toBeNull();
    expect(glow.starts).toHaveLength(0);
    expectExchangedFromBareUrl();
  });

  it('the glow tile failing over to classic with a tuning still goes live on the classic tile', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { resetR1GlowFallbackLog } = await import('./glow-fallback');
    resetR1GlowFallbackLog();
    glow.fail = 'wasm_load';
    openPage(`#t=${TICKET}&gov=gentle&tmax=4`);
    await findH1(R1_MEET_TILE_COPY.live.title);
    await settle();
    expect(document.querySelector('[data-tile="classic"]')).toHaveAttribute('data-fallback', 'wasm_load');
    expectExchangedFromBareUrl();
  });
});

describe('read before the strip', () => {
  it('StrictMode (double render, effects twice): the tuning changes nothing about the page outcome', async () => {
    // Under StrictMode's development double mount the page ends on the classic tile for ANY ticket
    // (with or without tuning; production builds do not double-mount). The tuning must not change that.
    // The page reaches that end state a few turns of the event loop after it goes live, so each run
    // waits for it: sampling a fixed moment compared a run still on its way with one that had arrived.
    const outcome = async (hash: string) => {
      const view = openPage(hash, true);
      await findH1(R1_MEET_TILE_COPY.live.title);
      await waitFor(() => expect(document.querySelector('[data-tile="classic"]')).not.toBeNull(), { timeout: 5_000 });
      await settle();
      const result = {
        glow: document.querySelector('[data-tile="glow"]') !== null,
        classic: document.querySelector('section.r1-meet-tile') !== null,
        engineStarts: glow.starts.length,
        badTuning: glow.starts.filter((start) => start.tuning !== undefined && JSON.stringify(start.tuning) !== '{"mode":"gentle","maxQuality":2}').length,
      };
      expectExchangedFromBareUrl();
      view.unmount();
      glow.starts.length = 0;
      h.meetExchange.mockClear();
      h.seenAt.length = 0;
      return result;
    };
    const plain = await outcome(`#t=${TICKET}`);
    const tuned = await outcome(`#t=${TICKET}&gov=gentle&tmax=2`);
    expect(tuned).toEqual(plain);
    expect(tuned.badTuning).toBe(0);
  });

  it('without StrictMode, every engine start gets the tuning and the exchange the ticket, from a bare URL', async () => {
    openPage(`#t=${TICKET}&gov=gentle&tmax=2`);
    await findH1(R1_MEET_TILE_COPY.live.title);
    await settle();
    expect(glow.starts.length).toBeGreaterThan(0);
    for (const start of glow.starts) expect(start.tuning).toEqual({ mode: 'gentle', maxQuality: 2 });
    expectExchangedFromBareUrl();
  });

  it('a tuning is never passed to the engine with a ticket, or anything else from the fragment', async () => {
    openPage(`#t=${TICKET}&gov=gentle`);
    await findH1(R1_MEET_TILE_COPY.live.title);
    for (const start of glow.starts) {
      expect(JSON.stringify(start.tuning)).not.toContain(TICKET);
      expect(Object.keys(start.tuning as object).sort()).toEqual(['maxQuality', 'mode']);
    }
  });
});

describe('hostile fragments', () => {
  it.each([
    [`#t=${TICKET}&gov=gentle&gov=hold`, [{ mode: 'gentle', maxQuality: null }, undefined]],
    [`#t=${TICKET}&tmax=9`, [undefined]],
    [`#t=${TICKET}&tmax=-1&gov=GENTLE`, [undefined]],
    [`#t=${TICKET}&tmax=1e1`, [undefined]],
    [`#t=${TICKET}&tmax=%31`, [{ mode: 'hold', maxQuality: 1 }, undefined]],
    [`#t=${TICKET}&gov=${'g'.repeat(200_000)}&tmax=${'4'.repeat(200_000)}`, [undefined]],
    [`#gov=gentle&tmax=3&t=${TICKET}&gov=%E0%A4%A&x=${'%00'.repeat(1000)}`, [{ mode: 'gentle', maxQuality: 3 }]],
  ] as const)('%s', async (hash, allowed) => {
    openPage(hash);
    await findH1(R1_MEET_TILE_COPY.live.title);
    await settle();
    expect(glow.starts.length).toBeGreaterThan(0);
    for (const start of glow.starts) expect(allowed as readonly unknown[]).toContainEqual(start.tuning);
    expectExchangedFromBareUrl();
  });

  it('`gov` hidden in the ticket value: the ticket is refused for its shape, nothing is sent, no tuning', async () => {
    openPage(`#t=${TICKET}%26gov%3Dgentle%26tmax%3D4`);
    await findH1(R1_MEET_TILE_COPY.idle.title);
    await settle();
    expect(h.meetExchange).not.toHaveBeenCalled();
    for (const start of glow.starts) expect(start.tuning).toBeUndefined();
    expect(window.location.hash).toBe('');
  });
});
