/**
 * m064-runtime-wiring.test.ts — the M064 wiring in the phone runtime (design
 * §2.4, §3.4, §5.4; attack S11).
 *
 * A REAL runtime is built with every dependency injected and its `phone-due`
 * loop is driven by fake timers. Five seams are wrapped pass-through (each
 * still runs the real code) only to record what the runtime hands them:
 *   - `runPhoneDuePass`       the pass deps (reader, urgent read);
 *   - `composeUrgentRead`     its four arguments;
 *   - `dialPhoneAttempt`      the dial deps (a fake: nothing is dialled);
 *   - `withRetrySlotFallback` how many wrappers a runtime builds;
 *   - the pool / stamp factories, how often they are built and with what.
 *
 * THE OFF STATE is proved, not asserted in prose: with `PHONE_DIAL_STAMP`,
 * `PHONE_CALLER_POOL` and `PLIVO_CALLBACK_ENABLED` unset and the default read
 * mode, the pass gets the injected reader itself, the urgent read gets main's
 * three halves plus `undefined`, the deps carry no urgent key, the dial deps
 * are main's nine keys, no factory runs, the client is never called and no
 * M064 log line is written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({
  passDeps: [] as Array<Record<string, unknown>>,
  urgentArgs: [] as unknown[][],
  dialDeps: [] as Array<Record<string, unknown>>,
  slotWrappers: 0,
  poolBuilt: [] as unknown[],
  stampBuilt: [] as Array<{ client: unknown; opts: { onAnswer?: (code: string) => void } | undefined }>,
}));

vi.mock('../lib/phone-runtime/due-loop.js', async (original) => {
  const actual = await original<typeof import('../lib/phone-runtime/due-loop.js')>();
  return {
    ...actual,
    runPhoneDuePass: (async (deps, options) => {
      seen.passDeps.push(deps as unknown as Record<string, unknown>);
      return actual.runPhoneDuePass(deps, options);
    }) as typeof actual.runPhoneDuePass,
  };
});
vi.mock('../lib/phone-runtime/urgent-read.js', async (original) => {
  const actual = await original<typeof import('../lib/phone-runtime/urgent-read.js')>();
  return {
    ...actual,
    composeUrgentRead: ((...args: Parameters<typeof actual.composeUrgentRead>) => {
      seen.urgentArgs.push(args);
      return actual.composeUrgentRead(...args);
    }) as typeof actual.composeUrgentRead,
  };
});
vi.mock('../lib/phone-runtime/retry-slot-fallback.js', async (original) => {
  const actual = await original<typeof import('../lib/phone-runtime/retry-slot-fallback.js')>();
  return {
    ...actual,
    withRetrySlotFallback: ((...args: Parameters<typeof actual.withRetrySlotFallback>) => {
      seen.slotWrappers += 1;
      return actual.withRetrySlotFallback(...args);
    }) as typeof actual.withRetrySlotFallback,
  };
});
vi.mock('../integrations/phone-caller-lines/pool.js', async (original) => {
  const actual = await original<typeof import('../integrations/phone-caller-lines/pool.js')>();
  return {
    ...actual,
    createPhoneCallerLinePool: ((client, opts) => {
      seen.poolBuilt.push(client);
      return actual.createPhoneCallerLinePool(client, opts);
    }) as typeof actual.createPhoneCallerLinePool,
    createPhoneDialStamp: ((client, opts) => {
      seen.stampBuilt.push({ client, opts });
      return actual.createPhoneDialStamp(client, opts);
    }) as typeof actual.createPhoneDialStamp,
  };
});
vi.mock('../integrations/livekit-phone-dial/index.js', async (original) => {
  const actual = await original<typeof import('../integrations/livekit-phone-dial/index.js')>();
  return {
    ...actual,
    // Nothing is dialled: the deps are recorded and a refusal is answered.
    dialPhoneAttempt: (async (_input: unknown, deps: unknown) => {
      seen.dialDeps.push(deps as Record<string, unknown>);
      return { status: 'refused', refusal: 'room_unavailable', providerContacted: false };
    }) as unknown as typeof actual.dialPhoneAttempt,
    resolvePhoneSipClient: (() => ({ client: {} })) as unknown as typeof actual.resolvePhoneSipClient,
  };
});
vi.mock('../lib/phone-runtime/livekit-clients.js', async (original) => {
  const actual = await original<typeof import('../lib/phone-runtime/livekit-clients.js')>();
  // A non-null room client, so the dialer reaches `dialPhoneAttempt`.
  return { ...actual, createPhoneRoomClients: (() => ({})) as unknown as typeof actual.createPhoneRoomClients };
});

import {
  createPhoneRuntime,
  type PhoneRuntimeHandle,
  type PhoneRuntimeOptions,
} from '../lib/phone-runtime/runtime.js';
import { clearPhoneRuntimeRegistration, clearPhoneRuntimeStartFailure } from '../lib/phone-runtime/health.js';
import { loadPhoneScreeningConfig, type PhoneScreeningConfig, type PhoneStores } from '../lib/phone-screening/index.js';
import { loadPhoneDialConfig, type PhoneDialConfig } from '../integrations/livekit-phone-dial/index.js';
import type { PhoneRuntimeReader, DuePhoneEngagement } from '../lib/phone-runtime/read.js';
import type { PhoneDueRpcReader, PhoneDialableDueInput } from '../lib/phone-runtime/due-read.js';
import type { PhoneDueModes, PhoneRuntimeConfig } from '../lib/phone-runtime/config.js';
import type { Queue } from '../lib/queue/index.js';
import type { PhoneCallerLinePool, PhoneDialStamp } from '../integrations/phone-caller-lines/pool.js';

// ── fixtures ────────────────────────────────────────────────────────────

const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function screeningConfig(): PhoneScreeningConfig {
  return { ...loadPhoneScreeningConfig({} as NodeJS.ProcessEnv), screeningEnabled: true, runtimeEnabled: true, dialMode: 'synthetic' };
}
const RUNTIME_CONFIG: PhoneRuntimeConfig = {
  dueMs: 1_000, reclaimMs: 60_000, reconcileMs: 60_000, expireMs: 60_000,
  dueLimit: 3, reclaimLimit: 25, jobLeaseSeconds: 60, partialFinalizeGraceSec: 180,
};
/** The shipped dial config: trunk set, every M064 switch unset. */
const dialConfigFrom = (env: Record<string, string> = {}): PhoneDialConfig =>
  loadPhoneDialConfig({ PHONE_SIP_TRUNK_ID: 'ST_testtrunk', ...env } as NodeJS.ProcessEnv);

function makeStores(): PhoneStores {
  const ok = async () => ({ status: 'ok' as const, examined: 0, rolled: 0, skipped: 0, completed: 0, failed: 0, released: 0, expired: 0, finalized: 0, sessions: [] });
  return {
    async backlog() { return { status: 'ok', admission: { controlPresent: true, halted: false, haltReason: null } }; },
    async reclaimAttemptLeases() { return { status: 'ok', reclaimed: 0 }; },
    async expireAppointments() { return { status: 'ok', expired: 0 }; },
    async claimSweep() { return { status: 'ok' as const }; },
    sweepDayRolled: ok, sweepStrandedSessions: ok, sweepStrandedRecordings: ok, sweepSameDayRetry: ok,
    sweepOrphanSessions: ok, finalizePartialSessions: ok,
  } as unknown as PhoneStores;
}

function row(n: number, state: DuePhoneEngagement['state']): DuePhoneEngagement {
  return { engagementId: ID(n), state, candidateId: ID(100 + n), roleId: null, sessionId: null, nextEligibleAt: null, noAnswerAttempts: 0, updatedAt: null };
}

function makeReader(rows: readonly DuePhoneEngagement[] = []): PhoneRuntimeReader {
  return {
    async listDueEngagements() { return rows; },
    async listDialableNumbers() { return new Map(); },
    async findSessionForEngagement() { return null; },
    async findReusableSession() { return null; },
    async countLiveEngagements() { return 1; },
    async engagementOwningSession() { return null; },
    async readSessionForReuse() { return null; },
    consent: { async latestConsentRecord() { return null; }, async activeConsentTemplate() { return null; } },
  };
}

type DueReaderFake = PhoneDueRpcReader & { calls: string[] };
function makeDueReader(opts: { callback?: boolean } = {}): DueReaderFake {
  const calls: string[] = [];
  const read = (name: string) => async function (this: unknown, _input: PhoneDialableDueInput) {
    calls.push(this === reader ? name : `${name}:unbound`);
    return [] as readonly DuePhoneEngagement[];
  };
  const reader: DueReaderFake = {
    calls,
    async dueGate() { calls.push('dueGate'); throw new Error('not used'); },
    listDialableDue: read('listDialableDue'),
    listCallNowDue: read('listCallNowDue'),
    listWaTapDue: read('listWaTapDue'),
    listWaBookDue: read('listWaBookDue'),
    ...(opts.callback === false ? {} : { listCallbackDue: read('listCallbackDue') }),
    async stuckSessions() { calls.push('stuckSessions'); return 0; },
  };
  return reader;
}

/** A client whose every call is recorded; `rpc` answers what the test sets. */
function makeClient() {
  const rpcCalls: Array<{ name: string; args: unknown }> = [];
  let answer: { data: unknown; error: unknown } = { data: null, error: { message: 'unset' } };
  const client = {
    rpc(name: string, args: unknown) {
      rpcCalls.push({ name, args });
      const p = Promise.resolve(answer);
      return Object.assign(p, { abortSignal: () => p });
    },
    from(table: string) { rpcCalls.push({ name: `from:${table}`, args: null }); throw new Error('no table reads in this test'); },
  };
  return { client, rpcCalls, answer: (a: { data: unknown; error: unknown }) => { answer = a; } };
}

const emptyQueue = {
  async claim() { return null; }, async completeClaim() { return true; }, async failClaim() { return 'failed'; },
  async heartbeat() { return true; }, async deferClaim() { return 'deferred'; },
} as unknown as Queue;

const live: PhoneRuntimeHandle[] = [];
function build(over: Omit<Partial<PhoneRuntimeOptions>, 'client'> & { client?: unknown } = {}): PhoneRuntimeHandle {
  const handle = createPhoneRuntime({
    config: screeningConfig(),
    runtimeConfig: RUNTIME_CONFIG,
    dialConfig: dialConfigFrom(),
    queue: emptyQueue,
    stores: makeStores(),
    reader: makeReader(),
    dueReader: makeDueReader(),
    owner: 'phone-test-owner',
    scheduler: { random: () => 0.5 },
    probeSource: {} as NodeJS.ProcessEnv,
    ...over,
    client: (over.client ?? makeClient().client) as never,
  });
  expect(handle).not.toBeNull();
  live.push(handle!);
  return handle!;
}

/** Start the loops and run exactly `n` more due passes. */
async function passes(handle: PhoneRuntimeHandle, n: number): Promise<void> {
  if (!handle.scheduler.running()) handle.scheduler.start();
  const target = seen.passDeps.length + n;
  for (let i = 0; i < 400 && seen.passDeps.length < target; i++) await vi.advanceTimersByTimeAsync(50);
  expect(seen.passDeps.length).toBe(target);
}

/** Every log line written while the test runs (info → stdout, warn/error → console). */
let logs: string[] = [];
const logged = (code: string): string[] => logs.filter((l) => l.includes(code));
const M064_CODES = [
  'phone_caller_pool', 'phone_dial_stamp', 'phone_due_fallback_redials_held',
  'phone_due_fallback_slot_unreadable', 'plivo_callback', 'callback',
];

const MAIN_DIAL_DEP_KEYS = [
  'config', 'dialConfig', 'stores', 'admission', 'sip', 'room', 'leaseOwner', 'workerGate', 'onAgentJoinObservation',
];

beforeEach(() => {
  seen.passDeps.length = 0;
  seen.urgentArgs.length = 0;
  seen.dialDeps.length = 0;
  seen.slotWrappers = 0;
  seen.poolBuilt.length = 0;
  seen.stampBuilt.length = 0;
  logs = [];
  const keep = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  vi.spyOn(console, 'warn').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'info').mockImplementation(keep);
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { keep(String(chunk)); return true; }) as never);
  vi.stubEnv('PHONE_CALLER_POOL', '');
  vi.stubEnv('PHONE_DIAL_STAMP', '');
  vi.stubEnv('PLIVO_CALLBACK_ENABLED', '');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-24T06:00:00.000Z')); // 11:30 IST, inside the calling window
});

afterEach(async () => {
  clearPhoneRuntimeRegistration();
  clearPhoneRuntimeStartFailure();
  while (live.length > 0) await live.pop()!.stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const dial = async (deps: Record<string, unknown>): Promise<void> => {
  await (deps.dialer as { dial: (input: unknown) => Promise<unknown> }).dial({} as never);
};

// ── THE OFF STATE ───────────────────────────────────────────────────────

describe('every M064 switch off: the runtime is main\'s', () => {
  it('same reader object, main\'s urgent arguments and shape, main\'s dial deps, no factory, no call, no log', async () => {
    const reader = makeReader();
    const dueReader = makeDueReader();
    const c = makeClient();
    const handle = build({ reader, dueReader, client: c.client });
    await passes(handle, 2);

    for (const deps of seen.passDeps) {
      // Legacy read mode (the default): the injected reader itself, no wrapper.
      expect(deps.reader).toBe(reader);
      // No urgent switch: no urgent key at all (main's `return {}`).
      expect('listCallNowDue' in deps).toBe(false);
      expect('onCallNowReadFailed' in deps).toBe(false);
      expect('urgentScheduled' in deps).toBe(false);
    }
    expect(seen.slotWrappers).toBe(0);
    // composeUrgentRead: main's three halves (all off) and the fourth undefined.
    expect(seen.urgentArgs).toHaveLength(2);
    for (const args of seen.urgentArgs) expect(args).toEqual([undefined, undefined, undefined, undefined]);

    await dial(seen.passDeps[0]!);
    expect(seen.dialDeps).toHaveLength(1);
    expect(Object.keys(seen.dialDeps[0]!)).toEqual(MAIN_DIAL_DEP_KEYS);
    expect('callerLines' in seen.dialDeps[0]!).toBe(false);
    expect('dialStamp' in seen.dialDeps[0]!).toBe(false);

    expect(seen.poolBuilt).toEqual([]);
    expect(seen.stampBuilt).toEqual([]);
    // No database call from anything M064 (none at all from this runtime here).
    expect(c.rpcCalls).toEqual([]);
    expect(dueReader.calls).toEqual([]);
    for (const code of M064_CODES) expect(logged(code), code).toEqual([]);
  });

  it('with the other urgent switches on, the return shapes stay main\'s and the fourth argument stays undefined', async () => {
    const dueReader = makeDueReader();
    const handle = build({
      dueReader,
      callNowEnabled: () => true,
      waTapEnabled: () => true,
      waBookEnabled: () => false,
      // callbackEnabled absent (index.ts off: PLIVO_CALLBACK_ENABLED unset)
    });
    await passes(handle, 1);
    const args = seen.urgentArgs[0]!;
    expect(args).toHaveLength(4);
    expect(typeof args[0]).toBe('function');
    expect(typeof args[1]).toBe('function');
    expect(args[2]).toBeUndefined();
    expect(args[3]).toBeUndefined();
    const deps = seen.passDeps[0]!;
    expect(Object.keys(deps).filter((k) => ['listCallNowDue', 'onCallNowReadFailed', 'urgentScheduled'].includes(k)))
      .toEqual(['listCallNowDue', 'onCallNowReadFailed']);
  });
});

// ── AC-B40 / AC-B41 at the runtime level: the call-back half ────────────

describe('the call-back half of the urgent read (fourth argument)', () => {
  it('callbackEnabled false, throwing, or no reader method: undefined, and main\'s behaviour', async () => {
    for (const variant of [
      { callbackEnabled: () => false, callback: true },
      { callbackEnabled: () => { throw new Error('boom'); }, callback: true },
      { callbackEnabled: () => true, callback: false },
    ]) {
      seen.urgentArgs.length = 0;
      seen.passDeps.length = 0;
      const dueReader = makeDueReader({ callback: variant.callback });
      const handle = build({ dueReader, callbackEnabled: variant.callbackEnabled });
      await passes(handle, 1);
      expect(seen.urgentArgs[0]).toEqual([undefined, undefined, undefined, undefined]);
      expect('listCallNowDue' in seen.passDeps[0]!).toBe(false);
      await handle.stop();
      live.splice(live.indexOf(handle), 1);
    }
  });

  it('callbackEnabled true with the reader method: the fourth argument is the bound call-back read; no urgentScheduled', async () => {
    const dueReader = makeDueReader();
    const handle = build({ dueReader, callbackEnabled: () => true });
    await passes(handle, 1);
    const args = seen.urgentArgs[0]!;
    expect(args.slice(0, 3)).toEqual([undefined, undefined, undefined]);
    expect(typeof args[3]).toBe('function');
    await (args[3] as (i: PhoneDialableDueInput) => Promise<unknown>)({ nowIso: new Date().toISOString(), limit: 5, reconnectBackoffSeconds: 60 });
    expect(dueReader.calls).toContain('listCallbackDue'); // bound to the reader, not `:unbound`
    const deps = seen.passDeps[0]!;
    expect(typeof deps.listCallNowDue).toBe('function');
    expect(typeof deps.onCallNowReadFailed).toBe('function');
    expect('urgentScheduled' in deps).toBe(false);
  });

  it('urgentScheduled still depends on the booked half only', async () => {
    const handle = build({ dueReader: makeDueReader(), callbackEnabled: () => true, waBookEnabled: () => true });
    await passes(handle, 1);
    expect(seen.passDeps[0]!.urgentScheduled).toBe(true);
  });

  it('the switch is asked once per pass (a later change takes effect on the next pass)', async () => {
    let on = false;
    const handle = build({ dueReader: makeDueReader(), callbackEnabled: () => on });
    await passes(handle, 1);
    expect(seen.urgentArgs[0]![3]).toBeUndefined();
    on = true;
    await passes(handle, 1);
    expect(typeof seen.urgentArgs[1]![3]).toBe('function');
  });
});

// ── §3.4: the retry-slot fallback wrapper (AC-C11 at the runtime level) ──

describe('the re-dial slot wrapper on the fallback read', () => {
  const dialable: PhoneDueModes = { gate: 'backlog', read: 'dialable' };
  const input = (): Parameters<PhoneRuntimeReader['listDueEngagements']>[0] => ({
    nowIso: new Date().toISOString(), limit: 3, reconnectBackoffSeconds: 60,
  });

  it('legacy read mode: no wrapper, the pass reader is the injected reader', async () => {
    const reader = makeReader();
    const handle = build({ reader, dueModes: { gate: 'backlog', read: 'legacy' } });
    await passes(handle, 2);
    expect(seen.slotWrappers).toBe(0);
    expect(seen.passDeps.every((d) => d.reader === reader)).toBe(true);
  });

  it('dialable mode: built ONCE per runtime; a normal pass never touches it (no held read)', async () => {
    const reader = makeReader([row(1, 'eligible')]);
    const spy = vi.spyOn(reader, 'listDueEngagements');
    const dueReader = makeDueReader();
    const c = makeClient();
    const handle = build({ reader, dueReader, dueModes: dialable, client: c.client });
    await passes(handle, 2);
    expect(seen.slotWrappers).toBe(1);
    expect(seen.passDeps[0]!.reader).toBe(seen.passDeps[1]!.reader);
    expect(seen.passDeps[0]!.reader).not.toBe(reader);
    // The dialable read answered: the legacy read (and so the held read) never ran.
    expect(dueReader.calls.filter((k) => k === 'listDialableDue')).toHaveLength(2);
    expect(spy).not.toHaveBeenCalled();
    expect(c.rpcCalls).toEqual([]);
    // Everything else on the reader passes through to the reader itself.
    const wrapped = seen.passDeps[0]!.reader as PhoneRuntimeReader;
    expect(wrapped.consent).toBe(reader.consent);
  });

  it('one wrapper across passes: on:true read in pass 1, failed read in pass 2 drops the eligible rows (AC-C11)', async () => {
    const rows = [row(1, 'eligible'), row(2, 'reconnecting'), row(3, 'eligible')];
    const reader = makeReader(rows);
    const c = makeClient();
    const handle = build({ reader, dueModes: dialable, client: c.client });
    await passes(handle, 1);
    const pass1 = seen.passDeps[0]!.reader as PhoneRuntimeReader;

    c.answer({ data: { on: true, held: [] }, error: null });
    expect(await pass1.listDueEngagements(input())).toBe(rows);
    expect(c.rpcCalls.map((r) => r.name)).toEqual(['phone_retry_slot_held_ids']);
    expect(c.rpcCalls[0]!.args).toEqual({ p_now: expect.any(String), p_ids: [ID(1), ID(3)] });

    await passes(handle, 1);
    const pass2 = seen.passDeps[1]!.reader as PhoneRuntimeReader;
    expect(pass2).toBe(pass1);
    c.answer({ data: null, error: { message: 'down' } });
    const out = await pass2.listDueEngagements(input());
    expect(out.map((r) => r.engagementId)).toEqual([ID(2)]);
    // onFailed → the throttled warning; the drop of two rows → the held warning.
    expect(logged('phone_due_fallback_slot_unreadable')).toHaveLength(1);
    expect(logged('phone_due_fallback_slot_unreadable')[0]).toContain('phone_due_fallback');
    expect(logged('phone_due_fallback_redials_held')).toHaveLength(1);
    expect(logged('phone_due_fallback_redials_held')[0]).toContain('held.2');
  });

  it('slot off (on:false, held:[]) and a failed held read with no earlier on: the very rows of the reader', async () => {
    const rows = [row(1, 'eligible'), row(2, 'eligible')];
    const reader = makeReader(rows);
    const c = makeClient();
    const handle = build({ reader, dueModes: dialable, client: c.client });
    await passes(handle, 1);
    const wrapped = seen.passDeps[0]!.reader as PhoneRuntimeReader;
    c.answer({ data: { on: false, held: [] }, error: null });
    expect(await wrapped.listDueEngagements(input())).toBe(rows);
    c.answer({ data: null, error: { message: 'down' } });
    expect(await wrapped.listDueEngagements(input())).toBe(rows);
    expect(logged('phone_due_fallback_redials_held')).toEqual([]);
    // A test-gate read is left alone and makes no held read.
    const before = c.rpcCalls.length;
    expect(await wrapped.listDueEngagements({ ...input(), onlyEngagementId: ID(1) })).toBe(rows);
    expect(c.rpcCalls.length).toBe(before);
  });

  it('the two warnings are throttled to one a minute each', async () => {
    const rows = [row(1, 'eligible')];
    const c = makeClient();
    const handle = build({ reader: makeReader(rows), dueModes: dialable, client: c.client });
    await passes(handle, 1);
    const wrapped = seen.passDeps[0]!.reader as PhoneRuntimeReader;
    c.answer({ data: { on: true, held: [ID(1)] }, error: null });
    await wrapped.listDueEngagements(input());
    await wrapped.listDueEngagements(input());
    expect(logged('phone_due_fallback_redials_held')).toHaveLength(1);
    expect(logged('phone_due_fallback_redials_held')[0]).toContain('held.1');
    vi.setSystemTime(Date.now() + 61_000);
    await wrapped.listDueEngagements(input());
    expect(logged('phone_due_fallback_redials_held')).toHaveLength(2);
  });
});

// ── §2.4: the pool and the stamp ─────────────────────────────────────────

describe('the caller-line pool and the dial stamp deps', () => {
  it('stamp on only: the dial gets dialStamp (built once from the client), never callerLines', async () => {
    const c = makeClient();
    const handle = build({ dialConfig: dialConfigFrom({ PHONE_DIAL_STAMP: 'on' }), client: c.client });
    await passes(handle, 2);
    await dial(seen.passDeps[0]!);
    await dial(seen.passDeps[1]!);
    expect(seen.stampBuilt).toHaveLength(1);
    expect(seen.stampBuilt[0]!.client).toBe(c.client);
    expect(seen.poolBuilt).toEqual([]);
    expect(Object.keys(seen.dialDeps[0]!)).toEqual([...MAIN_DIAL_DEP_KEYS, 'dialStamp']);
    expect(seen.dialDeps[0]!.dialStamp).toBe(seen.dialDeps[1]!.dialStamp);
    expect(c.rpcCalls).toEqual([]); // building it reads nothing
  });

  it('pool and stamp on, bounce off: both deps; injected ones are used as given', async () => {
    const callerLines: PhoneCallerLinePool = { async pick() { return null; } };
    const dialStamp: PhoneDialStamp = { async stamp() {} };
    const handle = build({
      dialConfig: dialConfigFrom({ PHONE_DIAL_STAMP: 'on', PHONE_CALLER_POOL: 'on' }),
      callerLines, dialStamp,
    });
    await passes(handle, 1);
    await dial(seen.passDeps[0]!);
    expect(Object.keys(seen.dialDeps[0]!)).toEqual([...MAIN_DIAL_DEP_KEYS, 'callerLines', 'dialStamp']);
    expect(seen.dialDeps[0]!.callerLines).toBe(callerLines);
    expect(seen.dialDeps[0]!.dialStamp).toBe(dialStamp);
    expect(seen.poolBuilt).toEqual([]);
    expect(seen.stampBuilt).toEqual([]);
  });

  it('pool and stamp on, nothing injected: each factory runs once, with the runtime client', async () => {
    const c = makeClient();
    const handle = build({ dialConfig: dialConfigFrom({ PHONE_DIAL_STAMP: 'on', PHONE_CALLER_POOL: 'on' }), client: c.client });
    await passes(handle, 2);
    await dial(seen.passDeps[0]!);
    await dial(seen.passDeps[1]!);
    expect(seen.poolBuilt).toEqual([c.client]);
    expect(seen.stampBuilt).toHaveLength(1);
    expect(seen.dialDeps[0]!.callerLines).toBe(seen.dialDeps[1]!.callerLines);
  });

  it('options given while the switches are off are ignored: main\'s deps', async () => {
    const handle = build({ callerLines: { async pick() { return null; } }, dialStamp: { async stamp() {} } });
    await passes(handle, 1);
    await dial(seen.passDeps[0]!);
    expect(Object.keys(seen.dialDeps[0]!)).toEqual(MAIN_DIAL_DEP_KEYS);
  });

  it('a stamp answer other than stamped is one warning with its closed code', async () => {
    const handle = build({ dialConfig: dialConfigFrom({ PHONE_DIAL_STAMP: 'on' }) });
    await passes(handle, 1);
    seen.stampBuilt[0]!.opts!.onAnswer!('phone_dial_stamp_timeout');
    const lines = logged('phone_dial_stamp_timeout');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"error_category":"phone_dial_stamp"');
  });

  it('PHONE_CALLER_POOL=on with bounce on: the pool is ignored and said so ONCE at start', async () => {
    vi.stubEnv('PHONE_CALLER_POOL', 'on');
    const dialConfig = dialConfigFrom({ PHONE_DIAL_STAMP: 'on', PHONE_CALLER_POOL: 'on', PHONE_BOUNCE_MODE: 'true' });
    expect(dialConfig.callerPoolEnabled).toBe(false);
    const handle = build({ dialConfig });
    expect(logged('phone_caller_pool_ignored_bounce')).toHaveLength(1);
    await passes(handle, 2);
    await dial(seen.passDeps[0]!);
    expect(logged('phone_caller_pool_ignored_bounce')).toHaveLength(1);
    expect('callerLines' in seen.dialDeps[0]!).toBe(false);
    expect(seen.poolBuilt).toEqual([]);
  });

  it('no ignored-pool line with bounce off, or with the pool switch unset', async () => {
    vi.stubEnv('PHONE_CALLER_POOL', 'on');
    build({ dialConfig: dialConfigFrom({ PHONE_DIAL_STAMP: 'on', PHONE_CALLER_POOL: 'on' }) });
    vi.stubEnv('PHONE_CALLER_POOL', '');
    build({ dialConfig: dialConfigFrom({ PHONE_BOUNCE_MODE: 'true' }) });
    expect(logged('phone_caller_pool_ignored_bounce')).toEqual([]);
  });
});

// ── index.ts: the call-back switch handed to the runtime ─────────────────

describe('index.ts wiring (source)', () => {
  it('passes callbackEnabled from the call-back config, after waBookEnabled', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const path = await import('node:path');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const index = readFileSync(path.resolve(here, '../index.ts'), 'utf8');
    expect(index).toMatch(
      /waBookEnabled: \(\) => loadWhatsappConfig\(process\.env\)\.bookEnabled,\n(?:\s*\/\/.*\n)*\s*callbackEnabled: \(\) => loadPlivoCallbackConfig\(process\.env\)\.active,/,
    );
  });
});
