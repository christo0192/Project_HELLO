/**
 * M064 independent tests (WP-T1): the dial controller's two new optional
 * deps (`callerLines`, `dialStamp`), the `no_caller_line` refusal and the two
 * new dial-config flags.
 *
 * Written blind from design-v4 §2.1, §2.3, §5.7 and §8 AC-A1..A5, A8, A13,
 * A14. The harness follows the house style of `phone-dial-controller.test.ts`
 * (the same fakes and the same one mocked import); nothing else is replaced.
 *
 *   - Gate 1c (directly after Gate 1b): with `callerLines` present and bounce
 *     off, `pick(request.number.digest)`; null -> refused `no_caller_line`,
 *     providerContacted false, no attempt.
 *   - The stamp runs directly above Gate 5 (`const required`), only when
 *     `dialStamp` is present AND a lease token exists, with
 *     `{ attemptId, leaseToken, lineId: poolPick?.lineId ?? null, now }`.
 *   - Trunk: bounce ? bounceTrunkId : (poolPick?.trunkId ?? sipTrunkId).
 *   - Both deps absent: today's originate argument object.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const livekit = vi.hoisted(() => ({ configured: true }));
vi.mock('../lib/room-provisioning.js', () => ({
  requireLiveKitConfigured: (): void => {
    if (!livekit.configured) throw new Error('LIVEKIT_URL ... must be set');
  },
}));

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  LEASE_MARGIN_SECONDS,
  PHONE_DIAL_REFUSALS,
  dialPhoneAttempt,
  type PhoneDialDeps,
} from '../integrations/livekit-phone-dial/dial.js';
import { loadPhoneDialConfig } from '../integrations/livekit-phone-dial/config.js';
import { wrapDialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import { phoneParticipantIdentity, type PhoneSipClient } from '../integrations/livekit-phone-dial/sip.js';
import type { PhoneRoomServiceClientLike } from '../integrations/livekit-phone-dial/phone-room.js';
import { loadPhoneScreeningConfig } from '../lib/phone-screening/config.js';
import type { ConsentReader, ConsentRecordSnapshot } from '../lib/phone-screening/consent.js';
import type { AdmitPhoneAttemptResult, PhoneStores } from '../lib/phone-screening/ports.js';
import { PHONE_DUE_CODE_CLASS } from '../lib/phone-runtime/due-loop.js';
import {
  createPhoneDialStamp,
  STAMP_TIMEOUT_MS,
  type PhoneCallerLinePick,
  type PhoneCallerLinePool,
  type PhoneDialStamp,
} from '../integrations/phone-caller-lines/pool.js';

const ENGAGEMENT = '11111111-2222-4333-8444-555555555555';
const CANDIDATE = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const ATTEMPT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const EPOCH = 7;
/** 15:00 IST. */
const NOW = new Date('2026-09-14T09:30:00.000Z');
const NUMBER = wrapDialableNumber('+91' + '9' + '876543210');
const DIGEST = NUMBER.digest;
const ALL_SIX = ['ai_interview', 'recording', 'purpose', 'data_processing', 'retention', 'rights'];
const GRANTED: ConsentRecordSnapshot = { status: 'granted', consents: ALL_SIX, expiresAt: null };

const DIAL_CONFIG = loadPhoneDialConfig({
  PHONE_SIP_TRUNK_ID: 'trunk-main',
  PHONE_AGENT_NAME: 'phone-worker',
} as NodeJS.ProcessEnv);
const BOUNCE_CONFIG = loadPhoneDialConfig({
  PHONE_SIP_TRUNK_ID: 'trunk-main',
  PHONE_AGENT_NAME: 'phone-worker',
  PHONE_BOUNCE_MODE: 'true',
  PHONE_BOUNCE_TRUNK_ID: 'bounce-trunk',
  PHONE_BOUNCE_SIP_USER: 'hello_bounce',
} as NodeJS.ProcessEnv);
const REQUIRED = DIAL_CONFIG.originateTimeoutSeconds + LEASE_MARGIN_SECONDS;

const after = (s: number) => new Date(NOW.getTime() + s * 1000).toISOString();

function screeningConfig(over: Record<string, string> = {}) {
  return loadPhoneScreeningConfig({
    PHONE_SCREENING_ENABLED: 'true',
    PHONE_RUNTIME_ENABLED: 'true',
    PHONE_DIAL_MODE: 'live',
    PHONE_DIAL_ALLOWLIST: DIGEST,
    ...over,
  } as NodeJS.ProcessEnv);
}

let order: string[];
beforeEach(() => {
  order = [];
  livekit.configured = true;
});
afterEach(() => {
  vi.useRealTimers();
});

function harness(opts: {
  config?: ReturnType<typeof screeningConfig>;
  dialConfig?: typeof DIAL_CONFIG;
  admit?: AdmitPhoneAttemptResult;
  callerLines?: PhoneCallerLinePool;
  dialStamp?: PhoneDialStamp;
} = {}) {
  const admit = vi.fn(async () => {
    order.push('admit');
    return (opts.admit ?? {
      status: 'ok',
      attemptId: ATTEMPT,
      epoch: EPOCH,
      leaseToken: 'lease-token-1',
      leaseExpiresAt: after(REQUIRED + 60),
    }) as never;
  });
  const heartbeat = vi.fn(async () => {
    order.push('heartbeat');
    return { status: 'ok', leaseExpiresAt: after(REQUIRED + 30) } as never;
  });
  const unreachable = async (): Promise<never> => {
    throw new Error('phone_store_method_not_expected');
  };
  const stores = {
    admitAttempt: admit,
    heartbeatAttempt: heartbeat,
    abandonAttemptInfra: vi.fn(async () => ({ status: 'abandoned', restored: true })),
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
  const createRoom = vi.fn(async () => {
    order.push('room');
    return undefined;
  });
  const originate = vi.fn(async (_args: unknown) => {
    order.push('originate');
    return { participantIdentity: phoneParticipantIdentity(ATTEMPT), sipCallId: 'SC_1', synthetic: false } as never;
  });
  const sip: PhoneSipClient = { mode: 'live', createSipParticipant: originate } as unknown as PhoneSipClient;
  let fakeMs = NOW.getTime();
  const deps: PhoneDialDeps = {
    config: opts.config ?? screeningConfig(),
    agentJoinClock: { now: () => fakeMs, sleep: async (ms: number) => { fakeMs += ms; } },
    dialConfig: opts.dialConfig ?? DIAL_CONFIG,
    stores,
    admission: { consentReader },
    sip,
    room: {
      rooms: { createRoom, updateRoomMetadata: vi.fn(async () => undefined) } as unknown as PhoneRoomServiceClientLike,
      dispatch: { createDispatch: vi.fn(async () => undefined) },
    },
    leaseOwner: 'dialer-a',
    ...(opts.callerLines === undefined ? {} : { callerLines: opts.callerLines }),
    ...(opts.dialStamp === undefined ? {} : { dialStamp: opts.dialStamp }),
  };
  return { deps, admit, heartbeat, originate, createRoom };
}

function run(h: ReturnType<typeof harness>) {
  return dialPhoneAttempt(
    { engagementId: ENGAGEMENT, candidateId: CANDIDATE, sessionId: SESSION, kind: 'initial', number: NUMBER, now: NOW },
    h.deps,
  );
}

function poolReturning(p: PhoneCallerLinePick | null) {
  const pick = vi.fn(async (_d: string) => {
    order.push('pick');
    return p;
  });
  return { pool: { pick } as PhoneCallerLinePool, pick };
}
function stampSpy() {
  const stamp = vi.fn(async (_i: { attemptId: string; leaseToken: string; lineId: string | null; now: Date }) => {
    order.push('stamp');
  });
  return { dialStamp: { stamp } as PhoneDialStamp, stamp };
}
const PICK_B: PhoneCallerLinePick = { lineId: 'line-b-0000', trunkId: 'ST_b' };

// ═══════════════════════════════════════════════════════════════════════
describe('M064 dial config flags (AC-A2)', () => {
  const load = (e: Record<string, string>) => loadPhoneDialConfig({ PHONE_SIP_TRUNK_ID: 'trunk-main', ...e } as NodeJS.ProcessEnv);

  it('both unset: both false', () => {
    const c = load({});
    expect(c.dialStampEnabled).toBe(false);
    expect(c.callerPoolEnabled).toBe(false);
  });

  it('pool on with the stamp unset: pool false (the pool needs the stamp)', () => {
    const c = load({ PHONE_CALLER_POOL: 'on' });
    expect(c.callerPoolEnabled).toBe(false);
    expect(c.dialStampEnabled).toBe(false);
  });

  it('stamp on alone: stamp true, pool false', () => {
    const c = load({ PHONE_DIAL_STAMP: 'on' });
    expect(c.dialStampEnabled).toBe(true);
    expect(c.callerPoolEnabled).toBe(false);
  });

  it('both on with bounce on: pool false, stamp true', () => {
    const c = load({ PHONE_DIAL_STAMP: 'on', PHONE_CALLER_POOL: 'on', PHONE_BOUNCE_MODE: 'true' });
    expect(c.callerPoolEnabled).toBe(false);
    expect(c.dialStampEnabled).toBe(true);
  });

  it('both on with bounce off: pool true', () => {
    expect(load({ PHONE_DIAL_STAMP: 'on', PHONE_CALLER_POOL: 'on' }).callerPoolEnabled).toBe(true);
  });

  it('only the exact string "on" counts for either flag', () => {
    for (const v of ['ON', 'true', '1', 'yes', ' on', 'on ']) {
      const c = load({ PHONE_DIAL_STAMP: v, PHONE_CALLER_POOL: v });
      expect(c.dialStampEnabled, JSON.stringify(v)).toBe(false);
      expect(c.callerPoolEnabled, JSON.stringify(v)).toBe(false);
      expect(load({ PHONE_DIAL_STAMP: 'on', PHONE_CALLER_POOL: v }).callerPoolEnabled, JSON.stringify(v)).toBe(false);
    }
  });
});

describe('M064 refusal vocabulary (AC-A13)', () => {
  it('no_caller_line is a dial refusal and classed starving; not a row refusal', async () => {
    expect((PHONE_DIAL_REFUSALS as readonly string[]).includes('no_caller_line')).toBe(true);
    expect((PHONE_DUE_CODE_CLASS as Readonly<Record<string, string>>).no_caller_line).toBe('starving');
    const mod = (await import('../lib/phone-runtime/due-loop.js')) as unknown as { PHONE_DUE_ROW_REFUSALS?: ReadonlySet<string> };
    expect(mod.PHONE_DUE_ROW_REFUSALS?.has('no_caller_line') ?? false).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
describe('M064 dial: both deps absent is today\'s dial (AC-A1)', () => {
  it('the originate receives exactly today\'s argument object, trunk = PHONE_SIP_TRUNK_ID', async () => {
    const h = harness();
    const res = await run(h);
    expect(res.status).toBe('dialing');
    expect(h.originate).toHaveBeenCalledTimes(1);
    expect(h.originate.mock.calls[0][0]).toEqual({
      trunkId: 'trunk-main',
      target: { kind: 'number', number: NUMBER },
      roomName: res.roomName,
      attemptId: ATTEMPT,
      epoch: EPOCH,
      originateTimeoutSeconds: DIAL_CONFIG.originateTimeoutSeconds,
      ringTimeoutSeconds: screeningConfig().ringTimeoutSeconds,
      maxCallSeconds: DIAL_CONFIG.maxCallSeconds,
    });
    expect(order).toEqual(['admit', 'room', 'originate']);
  });
});

describe('M064 dial: the pool picks the trunk (AC-A3)', () => {
  it('pick -> ST_b: originate on ST_b; stamp once with that lineId; pick < admit < stamp < heartbeat < originate', async () => {
    const p = poolReturning(PICK_B);
    const s = stampSpy();
    // A short lease forces Gate 5's heartbeat, so its place in the order is observable.
    const h = harness({
      callerLines: p.pool,
      dialStamp: s.dialStamp,
      admit: { status: 'ok', attemptId: ATTEMPT, epoch: EPOCH, leaseToken: 'lease-token-1', leaseExpiresAt: after(REQUIRED - 10) },
    });
    const res = await run(h);
    expect(res.status).toBe('dialing');
    expect(p.pick).toHaveBeenCalledTimes(1);
    expect(p.pick).toHaveBeenCalledWith(DIGEST);
    expect((h.originate.mock.calls[0][0] as { trunkId: string }).trunkId).toBe('ST_b');
    expect(s.stamp).toHaveBeenCalledTimes(1);
    const arg = s.stamp.mock.calls[0][0];
    expect(arg.attemptId).toBe(ATTEMPT);
    expect(arg.leaseToken).toBe('lease-token-1');
    expect(arg.lineId).toBe('line-b-0000');
    expect(arg.now).toBeInstanceOf(Date);
    expect(arg.now.getTime()).toBeGreaterThanOrEqual(NOW.getTime());
    const idx = (k: string) => order.indexOf(k);
    expect(idx('pick')).toBeGreaterThanOrEqual(0);
    expect(idx('pick')).toBeLessThan(idx('admit'));
    expect(idx('admit')).toBeLessThan(idx('stamp'));
    expect(idx('stamp')).toBeLessThan(idx('heartbeat'));
    expect(idx('heartbeat')).toBeLessThan(idx('originate'));
  });

  it('the stamp comes after the room is provisioned (after the agent is in place)', async () => {
    const p = poolReturning(PICK_B);
    const s = stampSpy();
    await run(harness({ callerLines: p.pool, dialStamp: s.dialStamp }));
    expect(order.indexOf('room')).toBeLessThan(order.indexOf('stamp'));
    expect(order.indexOf('stamp')).toBeLessThan(order.indexOf('originate'));
  });

  it('the pool without the stamp: the trunk still comes from the pick', async () => {
    const p = poolReturning(PICK_B);
    const h = harness({ callerLines: p.pool });
    await run(h);
    expect((h.originate.mock.calls[0][0] as { trunkId: string }).trunkId).toBe('ST_b');
  });

  it('the stamp without the pool: lineId null, trunk = PHONE_SIP_TRUNK_ID', async () => {
    const s = stampSpy();
    const h = harness({ dialStamp: s.dialStamp });
    await run(h);
    expect(s.stamp.mock.calls[0][0].lineId).toBeNull();
    expect((h.originate.mock.calls[0][0] as { trunkId: string }).trunkId).toBe('trunk-main');
  });
});

describe('M064 dial: no caller line (AC-A4)', () => {
  it('pick -> null: refused no_caller_line, nothing else happens', async () => {
    const p = poolReturning(null);
    const s = stampSpy();
    const h = harness({ callerLines: p.pool, dialStamp: s.dialStamp });
    const res = await run(h);
    expect(res).toEqual({ status: 'refused', refusal: 'no_caller_line', providerContacted: false });
    expect(h.admit).not.toHaveBeenCalled();
    expect(h.createRoom).not.toHaveBeenCalled();
    expect(h.originate).not.toHaveBeenCalled();
    expect(s.stamp).not.toHaveBeenCalled();
  });

  it('the pool is not consulted when an earlier gate refuses (runtime off, no trunk)', async () => {
    const p1 = poolReturning(PICK_B);
    const r1 = await run(harness({ callerLines: p1.pool, config: screeningConfig({ PHONE_RUNTIME_ENABLED: 'false' }) }));
    expect(r1.refusal).toBe('runtime_disabled');
    expect(p1.pick).not.toHaveBeenCalled();

    const p2 = poolReturning(PICK_B);
    const r2 = await run(harness({
      callerLines: p2.pool,
      dialConfig: loadPhoneDialConfig({ PHONE_AGENT_NAME: 'phone-worker' } as NodeJS.ProcessEnv),
    }));
    expect(r2.refusal).toBe('transport_not_configured');
    expect(p2.pick).not.toHaveBeenCalled();
  });
});

describe('M064 dial: bounce mode ignores the pool (AC-A5)', () => {
  it('bounce on with both deps: pick not called, bounce trunk, stamp with lineId null', async () => {
    const p = poolReturning(PICK_B);
    const s = stampSpy();
    const h = harness({ dialConfig: BOUNCE_CONFIG, callerLines: p.pool, dialStamp: s.dialStamp });
    const res = await run(h);
    expect(res.status).toBe('dialing');
    expect(p.pick).not.toHaveBeenCalled();
    expect((h.originate.mock.calls[0][0] as { trunkId: string }).trunkId).toBe('bounce-trunk');
    expect(s.stamp).toHaveBeenCalledTimes(1);
    expect(s.stamp.mock.calls[0][0].lineId).toBeNull();
  });

  it('bounce on with a pool that would refuse: still dials (the pool is not asked)', async () => {
    const p = poolReturning(null);
    const h = harness({ dialConfig: BOUNCE_CONFIG, callerLines: p.pool });
    const res = await run(h);
    expect(res.status).toBe('dialing');
    expect(p.pick).not.toHaveBeenCalled();
  });
});

describe('M064 dial: no lease token (AC-A14)', () => {
  it('leaseToken undefined: the stamp is not called and the dial ends as today (lease_too_short)', async () => {
    const s = stampSpy();
    const h = harness({
      dialStamp: s.dialStamp,
      admit: { status: 'ok', attemptId: ATTEMPT, epoch: EPOCH, leaseExpiresAt: after(REQUIRED + 60) } as AdmitPhoneAttemptResult,
    });
    const res = await run(h);
    expect(s.stamp).not.toHaveBeenCalled();
    expect(res).toEqual({ status: 'refused', refusal: 'lease_too_short', attemptId: ATTEMPT, providerContacted: false });
    expect(h.originate).not.toHaveBeenCalled();
  });
});

describe('M064 dial: the stamp never changes the dial (AC-A8)', () => {
  function stampClient(outcome: 'never' | 'reject' | { data?: unknown; error?: unknown }) {
    const rpc = vi.fn(() => {
      const p: Promise<unknown> =
        outcome === 'never'
          ? new Promise(() => {})
          : outcome === 'reject'
            ? Promise.reject(new Error('boom'))
            : Promise.resolve({ data: outcome.data ?? null, error: outcome.error ?? null });
      const b = Object.assign(p, { abortSignal: () => b });
      return b;
    });
    return { rpc, client: { rpc } as unknown as SupabaseClient };
  }

  it('an RPC that never settles: the dial still originates after the 1,500 ms bound, with the timeout code', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const c = stampClient('never');
    const onAnswer = vi.fn();
    const h = harness({ dialStamp: createPhoneDialStamp(c.client, { onAnswer }), callerLines: poolReturning(PICK_B).pool });
    let settled = false;
    const p = run(h).then((r) => {
      settled = true;
      return r;
    });
    // Let the dial reach the stamp without moving the fake clock.
    for (let i = 0; i < 500 && c.rpc.mock.calls.length === 0; i += 1) await Promise.resolve();
    expect(c.rpc).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(STAMP_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    expect(h.originate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const res = await p;
    expect(res.status).toBe('dialing');
    expect(h.originate).toHaveBeenCalledTimes(1);
    expect((h.originate.mock.calls[0][0] as { trunkId: string }).trunkId).toBe('ST_b');
    expect(onAnswer.mock.calls).toEqual([['phone_dial_stamp_timeout']]);
  });

  it('a rejected RPC, an RPC error, fenced or invalid: the same dialing result as with no stamp', async () => {
    const baseline = await run(harness());
    for (const o of ['reject', { error: { message: 'x' } }, { data: 'fenced' }, { data: 'invalid' }] as const) {
      order = [];
      const c = stampClient(o);
      const onAnswer = vi.fn();
      const h = harness({ dialStamp: createPhoneDialStamp(c.client, { onAnswer }) });
      const res = await run(h);
      expect(res, JSON.stringify(o)).toEqual(baseline);
      expect((h.originate.mock.calls[0][0] as { trunkId: string }).trunkId).toBe('trunk-main');
      expect(onAnswer, JSON.stringify(o)).toHaveBeenCalledTimes(1);
    }
  });

  it('a client that throws synchronously inside the real stamp: the dial still originates', async () => {
    // The contract says stamp() never throws; this pins that the real factory
    // honours it even when the client itself throws synchronously.
    const throwing = { rpc: () => { throw new Error('client exploded'); } } as unknown as SupabaseClient;
    const h = harness({ dialStamp: createPhoneDialStamp(throwing) });
    const res = await run(h);
    expect(res.status).toBe('dialing');
  });
});
