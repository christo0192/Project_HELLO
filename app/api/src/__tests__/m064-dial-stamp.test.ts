/**
 * M064 WP-A — the dial controller with the caller-line pool and the dial stamp
 * (design-v4 §2.3 hunks 3–5; AC-A1, AC-A3, AC-A4, AC-A5, AC-A8, AC-A14, and the
 * TypeScript half of AC-A15).
 *
 * The OFF state is the first block: with neither dep, and with a dial config
 * loaded from an env where PHONE_DIAL_STAMP and PHONE_CALLER_POOL are unset,
 * the originate receives exactly today's argument object and nothing new is
 * called. Every number is built (`'+91' + '9' + '000000001'`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

// As in phone-dial-controller.test.ts: `provisionPhoneRoom` calls
// `requireLiveKitConfigured` directly, so that one import is mocked.
vi.mock('../lib/room-provisioning.js', () => ({
  requireLiveKitConfigured: (): void => undefined,
}));

import {
  LEASE_MARGIN_SECONDS,
  dialPhoneAttempt,
  type PhoneDialDeps,
  type PhoneDialResult,
} from '../integrations/livekit-phone-dial/dial.js';
import { loadPhoneDialConfig, type PhoneDialConfig } from '../integrations/livekit-phone-dial/config.js';
import { wrapDialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import { phoneParticipantIdentity } from '../integrations/livekit-phone-dial/sip.js';
import type { PhoneRoomServiceClientLike } from '../integrations/livekit-phone-dial/phone-room.js';
import {
  STAMP_TIMEOUT_MS,
  createPhoneDialStamp,
  type PhoneCallerLinePick,
  type PhoneCallerLinePool,
  type PhoneDialStamp,
} from '../integrations/phone-caller-lines/pool.js';
import { loadPhoneScreeningConfig } from '../lib/phone-screening/config.js';
import type { ConsentReader, ConsentRecordSnapshot } from '../lib/phone-screening/consent.js';
import type {
  AdmitPhoneAttemptResult,
  PhoneStores,
} from '../lib/phone-screening/ports.js';

const ENGAGEMENT = '11111111-2222-4333-8444-555555555555';
const CANDIDATE = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const ATTEMPT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const LINE_B = '0b0b0b0b-0000-4000-8000-00000000000b';
const EPOCH = 7;
const LEASE_TOKEN = 'lease-token-1';

/** 15:00 IST. */
const NOW = new Date('2026-09-14T09:30:00.000Z');

/** A BUILT number: never a real one. */
const NUMBER = wrapDialableNumber('+91' + '9' + '000000001');
const DIGEST = NUMBER.digest;

const ALL_SIX = ['ai_interview', 'recording', 'purpose', 'data_processing', 'retention', 'rights'];
const GRANTED: ConsentRecordSnapshot = { status: 'granted', consents: ALL_SIX, expiresAt: null };

/** Loaded with PHONE_DIAL_STAMP and PHONE_CALLER_POOL UNSET — today's config. */
const DIAL_CONFIG = loadPhoneDialConfig({
  PHONE_SIP_TRUNK_ID: 'trunk-main',
  PHONE_AGENT_NAME: 'phone-worker',
} as NodeJS.ProcessEnv);

const BOUNCE_CONFIG = loadPhoneDialConfig({
  PHONE_BOUNCE_MODE: 'true',
  PHONE_BOUNCE_TRUNK_ID: 'bounce-trunk',
  PHONE_BOUNCE_SIP_USER: 'hello_bounce',
  PHONE_AGENT_NAME: 'phone-worker',
  PHONE_DIAL_STAMP: 'on',
  PHONE_CALLER_POOL: 'on',
} as NodeJS.ProcessEnv);

const REQUIRED = DIAL_CONFIG.originateTimeoutSeconds + LEASE_MARGIN_SECONDS;

const screeningConfig = () => loadPhoneScreeningConfig({
  PHONE_SCREENING_ENABLED: 'true',
  PHONE_RUNTIME_ENABLED: 'true',
  PHONE_DIAL_MODE: 'live',
  PHONE_DIAL_ALLOWLIST: DIGEST,
} as NodeJS.ProcessEnv);

const after = (seconds: number): string => new Date(NOW.getTime() + seconds * 1000).toISOString();

function admitOk(over: Partial<AdmitPhoneAttemptResult> = {}): AdmitPhoneAttemptResult {
  return {
    status: 'ok',
    attemptId: ATTEMPT,
    epoch: EPOCH,
    leaseToken: LEASE_TOKEN,
    // SHORT on purpose: Gate 5 must heartbeat, so its place in the order is seen.
    leaseExpiresAt: after(10),
    ...over,
  };
}

let order: string[];
beforeEach(() => {
  order = [];
});
afterEach(() => {
  vi.useRealTimers();
});

interface Harness {
  deps: PhoneDialDeps;
  admit: ReturnType<typeof vi.fn>;
  heartbeat: ReturnType<typeof vi.fn>;
  originate: ReturnType<typeof vi.fn>;
}

function harness(opts: {
  dialConfig?: PhoneDialConfig;
  admit?: AdmitPhoneAttemptResult;
  heartbeat?: { status: string; leaseExpiresAt?: string };
  callerLines?: PhoneCallerLinePool;
  dialStamp?: PhoneDialStamp;
} = {}): Harness {
  const admit = vi.fn(async () => {
    order.push('admit');
    return (opts.admit ?? admitOk()) as never;
  });
  const heartbeat = vi.fn(async () => {
    order.push('heartbeat');
    return (opts.heartbeat ?? { status: 'ok', leaseExpiresAt: after(REQUIRED + 5) }) as never;
  });
  const unreachable = async (): Promise<never> => {
    throw new Error('phone_store_method_not_expected');
  };
  const stores = {
    admitAttempt: admit,
    heartbeatAttempt: heartbeat,
    abandonAttemptInfra: unreachable,
    heartbeatAttemptByEpoch: unreachable,
    applyEvent: unreachable,
  } as unknown as PhoneStores;
  const consentReader: ConsentReader = {
    async latestConsentRecord() {
      return GRANTED;
    },
    async activeConsentTemplate() {
      return { requiredConsents: ALL_SIX };
    },
  };
  const originate = vi.fn(async () => {
    order.push('originate');
    return {
      participantIdentity: phoneParticipantIdentity(ATTEMPT),
      sipCallId: 'SC_provider_1',
      synthetic: false,
    } as never;
  });
  let fakeMs = NOW.getTime();
  const deps: PhoneDialDeps = {
    config: screeningConfig(),
    agentJoinClock: { now: () => fakeMs, sleep: async (ms: number) => { fakeMs += ms; } },
    dialConfig: opts.dialConfig ?? DIAL_CONFIG,
    stores,
    admission: { consentReader },
    sip: { mode: 'live', createSipParticipant: originate },
    room: {
      rooms: {
        createRoom: async () => { order.push('room'); },
        updateRoomMetadata: async () => undefined,
      } as unknown as PhoneRoomServiceClientLike,
      dispatch: { createDispatch: async () => undefined },
    },
    leaseOwner: 'dialer-a',
    ...(opts.callerLines === undefined ? {} : { callerLines: opts.callerLines }),
    ...(opts.dialStamp === undefined ? {} : { dialStamp: opts.dialStamp }),
  };
  return { deps, admit, heartbeat, originate };
}

const run = (h: Harness): Promise<PhoneDialResult> => dialPhoneAttempt(
  { engagementId: ENGAGEMENT, candidateId: CANDIDATE, sessionId: SESSION, kind: 'initial', number: NUMBER, now: NOW },
  h.deps,
);

function fakePool(pick: PhoneCallerLinePick | null) {
  const fn = vi.fn(async (_digest: string) => {
    order.push('pick');
    return pick;
  });
  return { pool: { pick: fn } as PhoneCallerLinePool, pick: fn };
}

function fakeStamp() {
  const fn = vi.fn(async (_input: Parameters<PhoneDialStamp['stamp']>[0]) => {
    order.push('stamp');
  });
  return { stamp: { stamp: fn } as PhoneDialStamp, fn };
}

/** Today's exact originate argument object for the harness defaults. */
const TODAY_ORIGINATE = {
  trunkId: 'trunk-main',
  target: { kind: 'number', number: NUMBER },
  roomName: `phone-${SESSION}`,
  attemptId: ATTEMPT,
  epoch: EPOCH,
  originateTimeoutSeconds: DIAL_CONFIG.originateTimeoutSeconds,
  ringTimeoutSeconds: screeningConfig().ringTimeoutSeconds,
  maxCallSeconds: DIAL_CONFIG.maxCallSeconds,
};

// ═══════════════════════════════════════════════════════════════════════
// OFF (AC-A1)
// ═══════════════════════════════════════════════════════════════════════

describe('OFF: both deps absent — the dial is exactly today\'s', () => {
  it('a config loaded with both switches unset has both off, so the runtime wires neither dep', () => {
    expect(DIAL_CONFIG.dialStampEnabled).toBe(false);
    expect(DIAL_CONFIG.callerPoolEnabled).toBe(false);
  });

  it('createSipParticipant receives exactly today\'s argument object (trunk = sipTrunkId)', async () => {
    const h = harness();
    const res = await run(h);
    expect(res.status).toBe('dialing');
    expect(h.originate).toHaveBeenCalledTimes(1);
    expect(h.originate.mock.calls[0][0]).toStrictEqual(TODAY_ORIGINATE);
    expect(order).toEqual(['admit', 'room', 'heartbeat', 'originate']);
  });

  it('no RPC: a spy client handed to nothing is never called, and no pick/stamp happens', async () => {
    // The runtime builds the pool and the stamp only when the switches are on
    // (§2.4). Off, they do not exist; the dial reaches no client of theirs.
    const rpc = vi.fn();
    void ({ rpc } as unknown as SupabaseClient);
    const h = harness();
    await run(h);
    expect(rpc).not.toHaveBeenCalled();
    expect(order).not.toContain('pick');
    expect(order).not.toContain('stamp');
    expect(h.deps).not.toHaveProperty('callerLines');
    expect(h.deps).not.toHaveProperty('dialStamp');
  });

  it('the refusal paths are unchanged too (no token → lease_too_short, as today)', async () => {
    const h = harness({ admit: admitOk({ leaseToken: undefined }) });
    const res = await run(h);
    expect(res).toEqual({ status: 'refused', refusal: 'lease_too_short', attemptId: ATTEMPT, providerContacted: false });
  });
});

// ═══════════════════════════════════════════════════════════════════════
// ON
// ═══════════════════════════════════════════════════════════════════════

describe('pool and stamp wired', () => {
  it('AC-A3: originate uses the picked trunk; stamp once with that lineId; order pick < admission < stamp < Gate 5 heartbeat < originate', async () => {
    const { pool, pick } = fakePool({ lineId: LINE_B, trunkId: 'ST_b' });
    const { stamp, fn } = fakeStamp();
    const h = harness({ callerLines: pool, dialStamp: stamp });
    const res = await run(h);

    expect(res.status).toBe('dialing');
    expect(pick).toHaveBeenCalledTimes(1);
    expect(pick).toHaveBeenCalledWith(DIGEST);
    expect(fn).toHaveBeenCalledTimes(1);
    const input = fn.mock.calls[0][0];
    expect(input.attemptId).toBe(ATTEMPT);
    expect(input.leaseToken).toBe(LEASE_TOKEN);
    expect(input.lineId).toBe(LINE_B);
    expect(input.now).toBeInstanceOf(Date);
    expect(input.now.getTime()).toBeGreaterThanOrEqual(NOW.getTime());
    expect(h.originate.mock.calls[0][0]).toStrictEqual({ ...TODAY_ORIGINATE, trunkId: 'ST_b' });
    expect(order).toEqual(['pick', 'admit', 'room', 'stamp', 'heartbeat', 'originate']);
  });

  it('AC-A4: pick → null refuses no_caller_line before admission, with no network', async () => {
    const { pool } = fakePool(null);
    const { stamp, fn } = fakeStamp();
    const h = harness({ callerLines: pool, dialStamp: stamp });
    const res = await run(h);
    expect(res).toStrictEqual({ status: 'refused', refusal: 'no_caller_line', providerContacted: false });
    expect(h.admit).not.toHaveBeenCalled();
    expect(h.originate).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
    expect(order).toEqual(['pick']);
  });

  it('AC-A5: bounce on with both deps — pick not called, bounce trunk, stamp with lineId null', async () => {
    const { pool, pick } = fakePool({ lineId: LINE_B, trunkId: 'ST_b' });
    const { stamp, fn } = fakeStamp();
    const h = harness({ dialConfig: BOUNCE_CONFIG, callerLines: pool, dialStamp: stamp });
    const res = await run(h);
    expect(res.status).toBe('dialing');
    expect(pick).not.toHaveBeenCalled();
    expect((h.originate.mock.calls[0][0] as { trunkId: string }).trunkId).toBe('bounce-trunk');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0][0].lineId).toBeNull();
    // And the config itself kept the pool off under bounce.
    expect(BOUNCE_CONFIG.callerPoolEnabled).toBe(false);
  });

  it('stamp alone (no pool): trunk stays sipTrunkId, stamp carries lineId null', async () => {
    const { stamp, fn } = fakeStamp();
    const h = harness({ dialStamp: stamp });
    await run(h);
    expect(h.originate.mock.calls[0][0]).toStrictEqual(TODAY_ORIGINATE);
    expect(fn.mock.calls[0][0].lineId).toBeNull();
    expect(order).toEqual(['admit', 'room', 'stamp', 'heartbeat', 'originate']);
  });

  it('AC-A14: leaseToken undefined → stamp not called, the dial proceeds as today', async () => {
    const { pool } = fakePool({ lineId: LINE_B, trunkId: 'ST_b' });
    const { stamp, fn } = fakeStamp();
    const h = harness({ admit: admitOk({ leaseToken: undefined }), callerLines: pool, dialStamp: stamp });
    const res = await run(h);
    expect(fn).not.toHaveBeenCalled();
    // Today's answer without a token: Gate 5 cannot prove the lease.
    expect(res).toEqual({ status: 'refused', refusal: 'lease_too_short', attemptId: ATTEMPT, providerContacted: false });
  });

  it('AC-A15 (TS half): a stamped attempt then refused lease_too_short — stamp ran, no originate', async () => {
    const { stamp, fn } = fakeStamp();
    const h = harness({ dialStamp: stamp, heartbeat: { status: 'lease_lost' } });
    const res = await run(h);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(res.refusal).toBe('lease_too_short');
    expect(h.originate).not.toHaveBeenCalled();
    expect(order).toEqual(['admit', 'room', 'stamp', 'heartbeat']);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// AC-A8: a stamp that misbehaves never changes the dial
// ═══════════════════════════════════════════════════════════════════════

describe('AC-A8: the real stamp, misbehaving, never changes the dial result', () => {
  function stampOver(settle: () => Promise<{ data: unknown; error: unknown }>) {
    const onAnswer = vi.fn();
    const rpc = vi.fn(() => ({ abortSignal: () => settle() }));
    const stamp = createPhoneDialStamp({ rpc } as unknown as SupabaseClient, { onAnswer });
    return { stamp, onAnswer, rpc };
  }

  it('an RPC that never settles: the dial waits ≤ STAMP_TIMEOUT_MS, reports timeout, and still originates', async () => {
    vi.useFakeTimers();
    const { stamp, onAnswer } = stampOver(() => new Promise(() => undefined));
    const h = harness({ dialStamp: stamp });
    let result: PhoneDialResult | undefined;
    const pending = run(h).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(STAMP_TIMEOUT_MS - 1);
    expect(result).toBeUndefined();
    expect(h.originate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(onAnswer).toHaveBeenCalledWith('phone_dial_stamp_timeout');
    expect(result!.status).toBe('dialing');
    expect(h.originate.mock.calls[0][0]).toStrictEqual(TODAY_ORIGINATE);
  });

  for (const [label, settle, code] of [
    ['a thrown error', async () => { throw new Error('boom'); }, 'phone_dial_stamp_error'],
    ['a fenced answer', async () => ({ data: 'fenced', error: null }), 'phone_dial_stamp_fenced'],
    ['an error answer', async () => ({ data: null, error: { message: 'x' } }), 'phone_dial_stamp_error'],
  ] as const) {
    it(`${label}: same result as with no stamp`, async () => {
      const baseline = await run(harness());
      order = [];
      const { stamp, onAnswer } = stampOver(settle as () => Promise<{ data: unknown; error: unknown }>);
      const h = harness({ dialStamp: stamp });
      const res = await run(h);
      expect(onAnswer).toHaveBeenCalledWith(code);
      expect(res).toStrictEqual(baseline);
      expect(h.originate.mock.calls[0][0]).toStrictEqual(TODAY_ORIGINATE);
    });
  }
});
