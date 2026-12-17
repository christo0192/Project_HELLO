import { act, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Handlers {
  onPhase: (phase: string) => void;
  onLeadName: (name: string | null) => void;
  onRoleplayLeft: (seconds: number | null) => void;
  onAgentPresent: (present: boolean) => void;
  onEnded: (reason: 'agent_ended' | 'aborted' | 'disconnected') => void;
  onAgentAudioStats?: (source: { read: () => Promise<unknown> } | null) => void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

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
  /** The waits the runner asked for (the sleep is made instant for these tests). */
  sleeps: [] as number[],
  /** What the page handed the runner, before the instant sleep was swapped in. */
  runDeps: [] as Array<{
    ticket: string;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    isCancelled: () => boolean;
  }>,
  created: [] as Array<{
    handlers: Handlers;
    getAudioElement: () => HTMLAudioElement | null;
    controller: { connect: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };
  }>,
  connectImpl: null as null | ((handlers: Handlers) => Promise<void>),
}));

/**
 * The glow tile's engine (Rive, canvases) cannot run under jsdom: these page tests use a fake that
 * starts at once, so the glow tile (the default) is what they see. `glow.fail` makes it fail.
 */
const glow = vi.hoisted(() => ({
  starts: [] as Array<{ onReady: () => void; onFail: (reason: string) => void; feed: unknown }>,
  stops: 0,
  fail: null as string | null,
}));
vi.mock('../components/r1-meet-glow/glow-engine', () => ({
  startR1MeetGlowEngine: vi.fn((deps: { onReady: () => void; onFail: (reason: string) => void; feed: unknown }) => {
    glow.starts.push(deps);
    if (glow.fail) {
      const reason = glow.fail;
      queueMicrotask(() => deps.onFail(reason));
    } else {
      deps.onReady();
    }
    return {
      stop: () => {
        glow.stops += 1;
      },
    };
  }),
}));

vi.mock('../lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn() } } }));
vi.mock('../lib/r1/r1-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/r1/r1-api')>()),
  r1Api: { ...h.otherApi, meetExchange: h.meetExchange },
}));
vi.mock('../lib/r1/r1-meet-room', () => ({
  captureMeetAudio: h.captureMeetAudio,
  createR1MeetRoom: vi.fn((handlers: Handlers, getAudioElement: () => HTMLAudioElement | null) => {
    const controller = {
      connect: vi.fn(async () => {
        if (h.connectImpl) await h.connectImpl(handlers);
      }),
      dispose: vi.fn(),
    };
    h.created.push({ handlers, getAudioElement, controller });
    return controller;
  }),
}));
vi.mock('../lib/r1/r1-meet', async (importOriginal) => {
  const original = await importOriginal<typeof import('../lib/r1/r1-meet')>();
  return {
    ...original,
    runMeetExchange: vi.fn((deps: Parameters<typeof original.runMeetExchange>[0]) => {
      h.runDeps.push(deps);
      return original.runMeetExchange({
        ...deps,
        sleep: async (ms: number) => {
          h.sleeps.push(ms);
        },
      });
    }),
  };
});

import { ApiError } from '../lib/api-client';
import { R1ApiError } from '../lib/r1/r1-api';
import { R1_MEET_EXCHANGE_MAX_CALLS, R1_MEET_EXCHANGE_WAITS_MS } from '../lib/r1/r1-meet';
import { createR1MeetRoom } from '../lib/r1/r1-meet-room';
import { R1_PHASE_LABELS } from '../lib/r1/r1-phase';
import { R1_MEET_TILE_COPY } from '../components/candidate-r1/r1-meet-copy';
import { R1_SCENARIO_COPY } from '../components/candidate-r1/r1-scenario';
import { R1MeetBridgePage } from './R1MeetBridgePage';

const TICKET = 'meet-ticket-not-a-secret-0123456789abcdef';
const RESUME = 'resume-not-a-secret';
const GRANT = {
  status: 'ready',
  url: 'wss://lk.invalid',
  livekit_token: 'room-token',
  expires_at: null,
};
const PREPARING = { status: 'preparing', resume_token: RESUME, retry_after_sec: 3 };

let track: { stop: ReturnType<typeof vi.fn> };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function openPage(hash: string = `#t=${TICKET}`, strict = false) {
  window.history.replaceState(null, '', `/candidate/r1/meet${hash}`);
  return render(strict ? <StrictMode><R1MeetBridgePage /></StrictMode> : <R1MeetBridgePage />);
}

const findH1 = (name: string) => screen.findByRole('heading', { level: 1, name });
/** The tile on screen, glow (the default) or classic: both carry `data-state` and `data-reason`. */
const tile = () => document.querySelector('section[data-state]') as HTMLElement;

/** Let every pending promise in the page's chain settle (real timers: a macrotask drains them). */
async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 3; i += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  });
}

async function toLive() {
  openPage();
  await findH1(R1_MEET_TILE_COPY.live.title);
  return h.created[h.created.length - 1];
}

beforeEach(() => {
  vi.clearAllMocks();
  h.seenAt.length = 0;
  h.sleeps.length = 0;
  h.runDeps.length = 0;
  h.created.length = 0;
  h.connectImpl = null;
  glow.starts.length = 0;
  glow.stops = 0;
  glow.fail = null;
  track = { stop: vi.fn() };
  h.captureMeetAudio.mockResolvedValue(track);
  h.meetExchange.mockImplementation(async () => {
    h.seenAt.push(window.location.pathname + window.location.search + window.location.hash);
    return GRANT;
  });
  // jsdom has no WebRTC: give it the two APIs the capability check looks for.
  vi.stubGlobal('RTCPeerConnection', function RTCPeerConnection() {});
  Object.defineProperty(window.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window.navigator as { mediaDevices?: unknown }).mediaDevices;
  window.history.replaceState(null, '', '/');
});

function expectNothingSent(): void {
  expect(h.meetExchange).not.toHaveBeenCalled();
  for (const spy of Object.values(h.otherApi)) expect(spy).not.toHaveBeenCalled();
  expect(createR1MeetRoom).not.toHaveBeenCalled();
}

describe('the ticket', () => {
  it('without one, idles and makes no call and no media request', async () => {
    openPage('');
    await findH1(R1_MEET_TILE_COPY.idle.title);
    await settle();
    expect(tile()).toHaveAttribute('data-state', 'idle');
    expect(tile()).toHaveAttribute('data-reason', 'no_ticket');
    expectNothingSent();
    expect(h.captureMeetAudio).not.toHaveBeenCalled();
    expect(h.runDeps).toHaveLength(0);
  });

  it.each([
    ['too short', '#t=short-ticket'],
    ['the wrong key', `#x=${TICKET}`],
    ['no key at all', `#${TICKET}`],
    ['characters outside the alphabet', `#t=${TICKET.slice(0, 40)}!`],
  ])('that is %s idles with no call, and the fragment is stripped all the same', async (_what, hash) => {
    openPage(hash);
    await findH1(R1_MEET_TILE_COPY.idle.title);
    await settle();
    expect(window.location.pathname).toBe('/candidate/r1/meet');
    expect(window.location.hash).toBe('');
    expectNothingSent();
    expect(h.captureMeetAudio).not.toHaveBeenCalled();
  });

  it('is stripped from the address bar BEFORE the first exchange, and sent only in the body', async () => {
    openPage();
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(h.seenAt).toEqual(['/candidate/r1/meet']);
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
    expect(h.meetExchange).toHaveBeenCalledWith(TICKET, null);
    expect(window.location.href).not.toContain(TICKET);
    expect(document.documentElement.innerHTML).not.toContain(TICKET);
    expect(document.documentElement.innerHTML).not.toContain('room-token');
  });
});

describe('before any call', () => {
  it('an unsupported browser shows the cannot-join tile and sends the ticket nowhere', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    openPage();
    await findH1(R1_MEET_TILE_COPY.unavailable.title);
    await settle();
    expect(tile()).toHaveAttribute('data-reason', 'unsupported');
    expectNothingSent();
    expect(h.captureMeetAudio).not.toHaveBeenCalled();
  });

  it('no meeting audio shows the cannot-join tile and spends no ticket', async () => {
    h.captureMeetAudio.mockRejectedValue(new Error('NotAllowedError'));
    openPage();
    await findH1(R1_MEET_TILE_COPY.unavailable.title);
    await settle();
    expect(tile()).toHaveAttribute('data-reason', 'no_audio');
    expectNothingSent();
  });

  it('captures the meeting audio before the exchange starts', async () => {
    const order: string[] = [];
    h.captureMeetAudio.mockImplementation(async () => {
      order.push('capture');
      return track;
    });
    h.meetExchange.mockImplementation(async () => {
      order.push('exchange');
      return GRANT;
    });
    openPage();
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(order).toEqual(['capture', 'exchange']);
  });
});

describe('the exchange', () => {
  it('under StrictMode is sent exactly once, after exactly one capture', async () => {
    openPage(`#t=${TICKET}`, true);
    await findH1(R1_MEET_TILE_COPY.live.title);
    await settle();
    expect(h.captureMeetAudio).toHaveBeenCalledTimes(1);
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
    expect(createR1MeetRoom).toHaveBeenCalledTimes(1);
    expect(h.created[0].controller.connect).toHaveBeenCalledTimes(1);
  });

  it('joins the room with the grant and the captured track, and plays into the hidden audio element', async () => {
    const room = await toLive();
    expect(room.controller.connect).toHaveBeenCalledWith('wss://lk.invalid', 'room-token', track);
    const element = room.getAudioElement();
    expect(element).toBeInstanceOf(HTMLAudioElement);
    expect(element).toHaveAttribute('autoplay');
    expect(element).toHaveAttribute('playsinline');
    expect(element).toHaveClass('hidden');
    expect(track.stop).not.toHaveBeenCalled();
    for (const spy of Object.values(h.otherApi)) expect(spy).not.toHaveBeenCalled();
  });

  it('idles when the server says the Meet switch is off, and stops the meeting audio', async () => {
    h.meetExchange.mockRejectedValue(new R1ApiError('meet_disabled', 503));
    openPage();
    await findH1(R1_MEET_TILE_COPY.idle.title);
    await settle();
    expect(tile()).toHaveAttribute('data-reason', 'disabled');
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalled();
    expect(createR1MeetRoom).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid_request', 400, 'invalid'],
    ['ticket_unknown', 404, 'invalid'],
    ['ticket_already_claimed', 409, 'claimed'],
    ['ticket_not_yet_valid', 425, 'not_yet'],
    ['ticket_expired', 410, 'expired'],
    ['round_not_live', 409, 'round_closed'],
    // A hintless 503 on a fresh ticket may come after the claim: terminal.
    ['service_unavailable', 503, 'unavailable'],
    ['http_500', 500, 'unavailable'],
    ['some_new_conflict', 409, 'unavailable'],
    ['r1_malformed_response', 200, 'malformed'],
  ])('answered %s (%i) shows the cannot-join tile after ONE call', async (code, status, reason) => {
    h.meetExchange.mockRejectedValue(new R1ApiError(code, status));
    openPage();
    await findH1(R1_MEET_TILE_COPY.unavailable.title);
    await settle();
    expect(tile()).toHaveAttribute('data-reason', reason);
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
    expect(h.sleeps).toEqual([]);
    expect(track.stop).toHaveBeenCalled();
    expect(createR1MeetRoom).not.toHaveBeenCalled();
  });

  it('says it is preparing on a 202, then joins on the 200 with the resume token', async () => {
    const second = deferred<typeof GRANT>();
    h.meetExchange
      .mockResolvedValueOnce(PREPARING)
      .mockImplementationOnce(() => second.promise);
    openPage();
    await screen.findByText(R1_MEET_TILE_COPY.connecting.body);
    await settle();
    expect(tile()).toHaveAttribute('data-state', 'connecting');
    expect(tile()).toHaveAttribute('data-reason', 'preparing');
    expect(h.meetExchange).toHaveBeenCalledTimes(2);
    expect(h.meetExchange).toHaveBeenNthCalledWith(1, TICKET, null);
    expect(h.meetExchange).toHaveBeenNthCalledWith(2, TICKET, RESUME);
    expect(h.sleeps).toEqual([3_000]);
    await act(async () => {
      second.resolve(GRANT);
    });
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(h.created[0].controller.connect).toHaveBeenCalledWith('wss://lk.invalid', 'room-token', track);
    expect(document.documentElement.innerHTML).not.toContain(RESUME);
  });

  it('asks again after a short-lived refusal answered before the claim, waiting on its hint', async () => {
    // The DeepSeek probe (503 r1_unavailable, retry_after_sec 30), then a rate limit: the ticket
    // is still unspent, so the bridge asks again with it alone instead of a dead tile.
    h.meetExchange
      .mockRejectedValueOnce(new R1ApiError('r1_unavailable', 503, null, 30))
      .mockRejectedValueOnce(new R1ApiError('rate_limited', 429))
      .mockResolvedValueOnce(GRANT);
    openPage();
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(h.meetExchange).toHaveBeenCalledTimes(3);
    expect(h.meetExchange).toHaveBeenNthCalledWith(2, TICKET, null);
    expect(h.meetExchange).toHaveBeenNthCalledWith(3, TICKET, null);
    expect(h.sleeps).toEqual([30_000, 5_000]);
    expect(track.stop).not.toHaveBeenCalled();
  });

  it('retries a network failure within the same budget', async () => {
    h.meetExchange
      .mockRejectedValueOnce(new ApiError('network_error', 0))
      .mockResolvedValueOnce(GRANT);
    openPage();
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(h.meetExchange).toHaveBeenCalledTimes(2);
    expect(h.meetExchange).toHaveBeenNthCalledWith(2, TICKET, null);
    expect(h.sleeps).toEqual([3_000]);
  });

  it('gives up after the bounded schedule when the worker never comes up', async () => {
    h.meetExchange.mockResolvedValue(PREPARING);
    openPage();
    await findH1(R1_MEET_TILE_COPY.unavailable.title);
    await settle();
    expect(tile()).toHaveAttribute('data-reason', 'timeout');
    expect(h.meetExchange).toHaveBeenCalledTimes(R1_MEET_EXCHANGE_MAX_CALLS);
    expect(h.sleeps).toEqual([...R1_MEET_EXCHANGE_WAITS_MS]);
    expect(track.stop).toHaveBeenCalled();
    expect(createR1MeetRoom).not.toHaveBeenCalled();
  });

  it('wires the runner with the ticket, a timer sleep, the monotonic clock and the mount flag', async () => {
    const { unmount } = openPage();
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(h.runDeps).toHaveLength(1);
    const deps = h.runDeps[0];
    expect(deps.ticket).toBe(TICKET);
    const before = performance.now();
    const read = deps.now();
    expect(read).toBeGreaterThanOrEqual(before);
    expect(read).toBeLessThanOrEqual(performance.now());
    expect(deps.isCancelled()).toBe(false);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let slept = false;
    void deps.sleep(5_000).then(() => {
      slept = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(slept).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(slept).toBe(true);
    vi.useRealTimers();

    unmount();
    expect(deps.isCancelled()).toBe(true);
  });
});

describe('leaving early', () => {
  it('unmounted during the exchange: no room, the track stopped, no further call', async () => {
    const pending = deferred<typeof GRANT>();
    h.meetExchange.mockImplementation(() => pending.promise);
    const { unmount } = openPage();
    await settle();
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
    unmount();
    expect(track.stop).toHaveBeenCalled();
    pending.resolve(GRANT);
    await settle();
    expect(createR1MeetRoom).not.toHaveBeenCalled();
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
  });

  it('unmounted during a 202 wait: no further call', async () => {
    const pending = deferred<typeof PREPARING>();
    h.meetExchange.mockImplementation(() => pending.promise);
    const { unmount } = openPage();
    await settle();
    unmount();
    pending.resolve(PREPARING);
    await settle();
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
    expect(createR1MeetRoom).not.toHaveBeenCalled();
  });

  it('unmounted while the audio is being captured: the track is stopped and nothing is sent', async () => {
    const pending = deferred<typeof track>();
    h.captureMeetAudio.mockImplementation(() => pending.promise);
    const { unmount } = openPage();
    await settle();
    unmount();
    pending.resolve(track);
    await settle();
    expect(track.stop).toHaveBeenCalled();
    expectNothingSent();
  });

  it('unmounted while connecting: the controller is disposed and the track stopped', async () => {
    const pending = deferred<void>();
    h.connectImpl = () => pending.promise;
    const { unmount } = openPage();
    await settle();
    expect(h.created).toHaveLength(1);
    unmount();
    expect(h.created[0].controller.dispose).toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
    pending.resolve();
    await settle();
  });
});

describe('the room', () => {
  it('a failed connect shows the cannot-join tile, disposes the controller and stops the audio', async () => {
    h.connectImpl = async () => {
      throw new Error('could not establish signal connection');
    };
    openPage();
    await findH1(R1_MEET_TILE_COPY.unavailable.title);
    expect(tile()).toHaveAttribute('data-reason', 'connect_failed');
    expect(h.created[0].controller.dispose).toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
  });

  it('an ending while connecting is never replaced by the live tile', async () => {
    h.connectImpl = async (handlers) => {
      handlers.onEnded('agent_ended');
    };
    openPage();
    await findH1(R1_MEET_TILE_COPY.ended.agent_ended.title);
    await settle();
    expect(tile()).toHaveAttribute('data-state', 'ended');
    expect(track.stop).toHaveBeenCalled();
  });

  it('the interviewer drives the tile: presence, phase label, lead card and clock', async () => {
    const room = await toLive();
    expect(screen.getByRole('status')).toHaveTextContent('Connecting');
    act(() => room.handlers.onAgentPresent(true));
    expect(screen.getByRole('status')).toHaveTextContent('Interview in progress');
    act(() => room.handlers.onPhase('icebreaker'));
    expect(screen.getByRole('status')).toHaveTextContent(R1_PHASE_LABELS.icebreaker.label);
    expect(screen.queryByText(R1_PHASE_LABELS.icebreaker.detail)).toBeNull();
    expect(screen.queryByRole('region', { name: R1_SCENARIO_COPY.heading })).toBeNull();

    act(() => {
      room.handlers.onPhase('transition');
      room.handlers.onLeadName('Meera Iyer');
      room.handlers.onRoleplayLeft(480);
    });
    expect(screen.getByRole('status')).toHaveTextContent('Mock call briefing');
    const card = screen.getByRole('region', { name: R1_SCENARIO_COPY.heading });
    expect(card).toHaveTextContent('Meera Iyer');
    expect(card).toHaveTextContent(R1_SCENARIO_COPY.price);
    expect(card).toHaveTextContent(R1_SCENARIO_COPY.intro);
    expect(screen.getByRole('timer')).toHaveTextContent('Mock call · 8 min left');

    act(() => room.handlers.onPhase('roleplay'));
    expect(screen.getByRole('status')).toHaveTextContent(R1_PHASE_LABELS.roleplay.label);
    expect(screen.getByRole('region', { name: R1_SCENARIO_COPY.heading })).toHaveClass(
      'r1-scenario--compact',
    );

    // A pause keeps the card of the phase the interview will resume in.
    act(() => room.handlers.onPhase('paused_disconnected'));
    expect(screen.getByRole('region', { name: R1_SCENARIO_COPY.heading })).toBeVisible();

    act(() => room.handlers.onPhase('wrapup'));
    expect(screen.queryByRole('region', { name: R1_SCENARIO_COPY.heading })).toBeNull();
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it.each([
    ['agent_ended' as const],
    ['aborted' as const],
    ['disconnected' as const],
  ])('ends with the %s tile and stops the meeting audio', async (reason) => {
    const room = await toLive();
    act(() => room.handlers.onEnded(reason));
    const copy = R1_MEET_TILE_COPY.ended[reason];
    expect(screen.getByRole('heading', { level: 1, name: copy.title })).toBeVisible();
    expect(screen.getByText(copy.body)).toBeVisible();
    expect(tile()).toHaveAttribute('data-reason', reason);
    expect(track.stop).toHaveBeenCalled();
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
  });
});

describe('the page itself', () => {
  it('declares a no-referrer policy in the document head while it is mounted', async () => {
    const { unmount } = openPage('');
    await findH1(R1_MEET_TILE_COPY.idle.title);
    expect(document.head.querySelector('meta[name="referrer"][content="no-referrer"]')).not.toBeNull();
    unmount();
    expect(document.head.querySelector('meta[name="referrer"]')).toBeNull();
  });

  it('passes axe while idle', async () => {
    const { container } = openPage('');
    await findH1(R1_MEET_TILE_COPY.idle.title);
    await expect(container).toHaveNoViolations();
  });

  it('passes axe while live with the briefing card on', async () => {
    const room = await toLive();
    act(() => {
      room.handlers.onAgentPresent(true);
      room.handlers.onPhase('transition');
      room.handlers.onLeadName('Meera Iyer');
      room.handlers.onRoleplayLeft(480);
    });
    await expect(document.body).toHaveNoViolations();
  });
});

describe('the camera tile (glow by default, classic by the switch or on any failure)', () => {
  it('draws the glow tile by default, starts its engine once, and feeds it from the room', async () => {
    const room = await toLive();
    expect(tile()).toHaveAttribute('data-tile', 'glow');
    expect(document.querySelector('section.r1-meet-tile')).toBeNull();
    expect(glow.starts).toHaveLength(1);
    const feed = glow.starts[0].feed as {
      agentState: unknown;
      agentTrack: unknown;
      meetingTrack: unknown;
      reportedAgentLevel: number;
      segments: unknown[];
    };
    act(() => {
      room.handlers.onPhase('icebreaker');
      (room.handlers as unknown as { onAgentState: (s: string) => void }).onAgentState('thinking');
      (room.handlers as unknown as { onAgentAudioTrack: (t: unknown) => void }).onAgentAudioTrack({ id: 'played' });
      (room.handlers as unknown as { onReportedLevels: (a: number, l: number) => void }).onReportedLevels(0.2, 0.1);
      (room.handlers as unknown as { onAgentTranscript: (s: unknown[]) => void }).onAgentTranscript([
        { id: 'SG_1', text: 'Hello', final: false },
      ]);
    });
    expect(feed.agentState).toBe('thinking');
    expect(feed.agentTrack).toEqual({ id: 'played' });
    expect(feed.reportedAgentLevel).toBe(0.2);
    expect(feed.segments).toEqual([{ id: 'SG_1', text: 'Hello', final: false }]);
    // The feed changes never re-render the page: the label is still the phase.
    expect(screen.getByRole('status')).toHaveTextContent(R1_PHASE_LABELS.icebreaker.label);
  });

  it('the classic marker in the fragment draws the classic tile and never loads the engine', async () => {
    openPage(`#t=${TICKET}&tile=classic`);
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(document.querySelector('section.r1-meet-tile')).not.toBeNull();
    expect(document.querySelector('[data-tile="glow"]')).toBeNull();
    expect(glow.starts).toHaveLength(0);
    // The ticket beside the marker is the one exchanged, and the fragment is gone.
    expect(h.meetExchange.mock.calls[0][0]).toBe(TICKET);
    expect(window.location.hash).toBe('');
  });

  it('the governor tuning in the fragment reaches the engine; without it the engine gets no tuning (today)', async () => {
    openPage(`#t=${TICKET}&gov=gentle&tmax=2`);
    await findH1(R1_MEET_TILE_COPY.live.title);
    await settle();
    expect(glow.starts.length).toBeGreaterThan(0);
    for (const start of glow.starts) {
      expect((start as unknown as { tuning?: unknown }).tuning).toEqual({ mode: 'gentle', maxQuality: 2 });
    }
    expect(h.meetExchange.mock.calls[0][0]).toBe(TICKET);
    expect(window.location.hash).toBe('');
  });

  it('a plain ticket starts the engine with no tuning key at all', async () => {
    openPage(`#t=${TICKET}`);
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(glow.starts.length).toBeGreaterThan(0);
    for (const start of glow.starts) expect('tuning' in (start as object)).toBe(false);
  });

  it('the classic marker survives StrictMode (read before the strip)', async () => {
    openPage(`#t=${TICKET}&tile=classic`, true);
    await findH1(R1_MEET_TILE_COPY.live.title);
    expect(document.querySelector('section.r1-meet-tile')).not.toBeNull();
    expect(glow.starts).toHaveLength(0);
  });

  it('an engine failure brings the classic tile back with one bounded log line, and the voice element is never re-created', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { resetR1GlowFallbackLog } = await import('../components/r1-meet-glow/glow-fallback');
    resetR1GlowFallbackLog();
    glow.fail = 'wasm_load';
    const room = await toLive();
    const audioBefore = room.getAudioElement();
    expect(audioBefore).toBeInstanceOf(HTMLAudioElement);
    await settle();
    expect(document.querySelector('section.r1-meet-tile')).not.toBeNull();
    expect(document.querySelector('[data-tile="classic"]')).toHaveAttribute('data-fallback', 'wasm_load');
    expect(room.getAudioElement()).toBe(audioBefore);
    expect(audioBefore!.isConnected).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('r1_meet_tile_fallback wasm_load');
    // The classic tile carries on with the interview.
    act(() => room.handlers.onPhase('wrapup'));
    expect(screen.getByRole('status')).toHaveTextContent(R1_PHASE_LABELS.wrapup.label);
    expect(track.stop).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('stops the engine when the page goes', async () => {
    const view = openPage();
    await findH1(R1_MEET_TILE_COPY.live.title);
    view.unmount();
    expect(glow.stops).toBe(1);
  });
});

describe('the tile health report (fire and forget, never touches the call)', () => {
  /** Fake only the interval timer and the clock: the page's own chain keeps real timeouts. */
  function fakeClock(): void {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setInterval', 'clearInterval', 'performance'] });
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  }

  /**
   * Live, with the effects of going live already run. The live title is on screen at React's commit,
   * but the effect that starts the audio numbers runs in React's next task, and `toLive` can return
   * between the two. A clock jump at that moment sends the first report without `audio` and the
   * second with it (seen once on main). In a real call the first report is 15 s after live.
   */
  async function live() {
    const room = await toLive();
    await settle();
    return room;
  }

  function sentReports(): Array<Record<string, unknown>> {
    return h.otherApi.meetTileReport.mock.calls.map((call) => {
      expect(call[0]).toBe(TICKET);
      return call[1] as Record<string, unknown>;
    });
  }

  it('sends one closed report about 15 s after live, with the ticket, and calls nothing else', async () => {
    fakeClock();
    h.otherApi.meetTileReport.mockResolvedValue(undefined);
    await live();
    await advance(5_000);
    expect(h.otherApi.meetTileReport).not.toHaveBeenCalled();
    await advance(12_000);
    const reports = sentReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ tile: 'glow', fallback: null, stage: 'live', seq: 1 });
    const { audio, ...rest } = reports[0]!;
    for (const value of Object.values(rest)) {
      expect(['string', 'number', 'object'].includes(typeof value)).toBe(true);
      if (typeof value === 'object') expect(value).toBeNull();
    }
    // Live, but her audio never arrived here: the audio section says so, in integers only.
    expect(audio).toMatchObject({ samples: 0, packets_received: 0, worst_x100: null });
    for (const value of Object.values(audio as object)) expect(value === null || Number.isInteger(value)).toBe(true);
    for (const [name, spy] of Object.entries(h.otherApi)) {
      if (name !== 'meetTileReport') expect(spy, name).not.toHaveBeenCalled();
    }
    expect(h.meetExchange).toHaveBeenCalledTimes(1);
  });

  it('sends the end report at once when the interview ends', async () => {
    fakeClock();
    h.otherApi.meetTileReport.mockResolvedValue(undefined);
    const room = await live();
    await advance(16_000);
    act(() => room.handlers.onEnded('agent_ended'));
    await findH1(R1_MEET_TILE_COPY.ended.agent_ended.title);
    const reports = sentReports();
    expect(reports.map((report) => report.stage)).toEqual(['live', 'ended']);
    await advance(600_000);
    expect(h.otherApi.meetTileReport).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['throws', () => {
      throw new Error('boom');
    }],
    ['never resolves', () => new Promise<void>(() => undefined)],
    ['rejects', () => Promise.reject(new Error('offline'))],
  ])('a report that %s leaves the tile, the voice and the room untouched', async (_what, impl) => {
    fakeClock();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.otherApi.meetTileReport.mockImplementation(impl);
    const room = await live();
    const audio = room.getAudioElement();
    const section = tile();
    await advance(16_000);
    expect(h.otherApi.meetTileReport).toHaveBeenCalledTimes(1);
    act(() => room.handlers.onPhase('icebreaker'));
    expect(tile()).toBe(section);
    expect(tile()).toHaveAttribute('data-tile', 'glow');
    expect(tile()).toHaveAttribute('data-state', 'live');
    expect(screen.getByRole('status')).toHaveTextContent(R1_PHASE_LABELS.icebreaker.label);
    expect(room.getAudioElement()).toBe(audio);
    expect(audio!.isConnected).toBe(true);
    expect(track.stop).not.toHaveBeenCalled();
    expect(room.controller.dispose).not.toHaveBeenCalled();
    expect(glow.stops).toBe(0);
    // The reporter keeps its own schedule: the next report still goes, two minutes on.
    await advance(121_000);
    expect(h.otherApi.meetTileReport).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('the glow tile report carries what the governor did, and an API from before it (400) gets the same report without it', async () => {
    fakeClock();
    // An API from before both sections: it refuses either.
    h.otherApi.meetTileReport.mockImplementation(async (_ticket: string, _report: unknown, withGovernor: boolean, withAudio: boolean) =>
      (withGovernor || withAudio ? 400 : 204));
    await live();
    const section = tile() as HTMLElement;
    Object.assign(section.dataset, {
      govDrops: '1', govClimbs: '0', govLastDrop: 'cost', govFirstDropS: '44', govFirstDropLiveS: '23',
      govL0S: '44', govL1S: '5', govL2S: '0', govL3S: '0', govL4S: '0', govL0Ms: '27', govL1Ms: '12',
    });
    await advance(17_000);
    const calls = h.otherApi.meetTileReport.mock.calls as unknown as Array<[string, Record<string, unknown>, boolean, boolean]>;
    const shape = () => calls.map((call) => [call[2], call[3], call[1].seq]);
    expect(shape()).toEqual([[true, true, 1], [true, false, 1], [false, false, 1]]);
    expect(calls[0][1].governor).toMatchObject({ drops: 1, last_drop: 'cost', first_drop_s: 44, l0_ms: 27, l2_ms: null });
    // The rest of the page load goes without both sections: one call per report.
    await advance(121_000);
    expect(shape()).toEqual([[true, true, 1], [true, false, 1], [false, false, 1], [false, false, 2]]);
  });

  it('the API live before the audio numbers (400 to `audio`) gets the governor report after one re-send', async () => {
    fakeClock();
    h.otherApi.meetTileReport.mockImplementation(async (_ticket: string, _report: unknown, _withGovernor: boolean, withAudio: boolean) =>
      (withAudio ? 400 : 204));
    await live();
    Object.assign((tile() as HTMLElement).dataset, {
      govDrops: '0', govClimbs: '0', govL0S: '16', govL1S: '0', govL2S: '0', govL3S: '0', govL4S: '0',
    });
    await advance(17_000);
    await advance(121_000);
    const calls = h.otherApi.meetTileReport.mock.calls as unknown as Array<[string, Record<string, unknown>, boolean, boolean]>;
    expect(calls.map((call) => [call[2], call[3], call[1].seq])).toEqual([[true, true, 1], [true, false, 1], [true, false, 2]]);
  });

  it("carries how her voice arrived, read from her receiver's statistics every 2 s while live, and stops reading at the end", async () => {
    fakeClock();
    h.otherApi.meetTileReport.mockResolvedValue(204);
    const room = await live();
    let packets = 0;
    const read = vi.fn(async () => {
      packets += 100;
      return new Map([['IT', {
        type: 'inbound-rtp', kind: 'audio', id: 'IT', packetsReceived: packets, packetsLost: 2, jitter: 0.003,
        concealedSamples: 960, silentConcealedSamples: 0, concealmentEvents: 1, totalSamplesReceived: packets * 960,
        jitterBufferDelay: packets * 960 * 0.05, jitterBufferEmittedCount: packets * 960,
      }]]);
    });
    act(() => room.handlers.onAgentAudioStats?.({ read }));
    // A second at a time, so each read's answer lands before the next tick (as in a browser).
    for (let i = 0; i < 17; i += 1) await advance(1_000);
    const first = sentReports()[0]!;
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(7);
    expect(first.audio).toMatchObject({ packets_lost: 2, jitter_ms: 3, jitter_ms_max: 3, conceal_events: 1, jb_ms: 50 });
    // Every answered read is one sample (the newest read may still be on its way).
    expect((first.audio as { samples: number }).samples).toBeGreaterThanOrEqual(read.mock.calls.length - 1);
    expect((first.audio as { samples: number }).samples).toBeLessThanOrEqual(read.mock.calls.length);
    // The audio element, the track and the room are untouched by the measuring.
    expect(track.stop).not.toHaveBeenCalled();
    expect(room.controller.dispose).not.toHaveBeenCalled();
    act(() => room.handlers.onEnded('agent_ended'));
    await findH1(R1_MEET_TILE_COPY.ended.agent_ended.title);
    const reads = read.mock.calls.length;
    for (let i = 0; i < 30; i += 1) await advance(2_000);
    expect(read).toHaveBeenCalledTimes(reads);
    const reports = sentReports();
    expect(reports.map((report) => report.stage)).toEqual(['live', 'ended']);
    expect((reports[1]!.audio as { samples: number }).samples).toBeGreaterThanOrEqual(reads - 1);
  });

  it('a stats read that throws or rejects leaves the tile, the voice and the room untouched', async () => {
    fakeClock();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.otherApi.meetTileReport.mockResolvedValue(204);
    const room = await live();
    const audio = room.getAudioElement();
    let calls = 0;
    act(() => room.handlers.onAgentAudioStats?.({
      read: () => {
        calls += 1;
        if (calls % 2) throw new Error('boom');
        return Promise.reject(new Error('gone'));
      },
    }));
    for (let i = 0; i < 17; i += 1) await advance(1_000);
    expect(calls).toBeGreaterThan(2);
    expect(tile()).toHaveAttribute('data-state', 'live');
    expect(room.getAudioElement()).toBe(audio);
    expect(track.stop).not.toHaveBeenCalled();
    expect(room.controller.dispose).not.toHaveBeenCalled();
    expect(sentReports()[0]!.audio).toMatchObject({ samples: 0 });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('with no ticket, never reports', async () => {
    fakeClock();
    openPage('');
    await findH1(R1_MEET_TILE_COPY.idle.title);
    await advance(300_000);
    expect(h.otherApi.meetTileReport).not.toHaveBeenCalled();
  });
});
