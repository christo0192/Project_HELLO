/**
 * The dial pace (2026-12-26): due call-backs read on their own, and a minimum
 * gap between ordinary dials (`PHONE_DIAL_MIN_GAP_SEC`, 0 = off).
 *
 * Two facts drove it. `list_phone_due` returns first calls and booked
 * call-backs in ONE list, oldest first, and a pass reads at most 125 rows of
 * it, so a call-back booked after a large import was not reached for hours.
 * And the calling rate was set by how slowly a server starts, so faster
 * servers would have sped the calling up.
 *
 * The fakes here honour `limit` and order as production does, and the fake
 * dialer can take TIME (it moves the clock), because the gap is about time.
 */

import { describe, it, expect } from 'vitest';
import {
  PHONE_DUE_CODE_CLASS,
  PHONE_DUE_HELD,
  createPhoneDueStarvationTracker,
  phoneDueHeldNobodyDialled,
  phoneDueHeldSummary,
  phoneDueReadWindow,
  runPhoneDuePass,
  type PhoneDueDeps,
  type PhoneDueResult,
} from '../lib/phone-runtime/due-loop.js';
import { createPhoneDialPace, type PhoneDialPace } from '../lib/phone-runtime/dial-pace.js';
import {
  PHONE_DIAL_MIN_GAP_BOUNDS,
  loadPhoneDialMinGapSec,
} from '../lib/phone-runtime/config.js';
import type { DuePhoneEngagement, PhoneRuntimeReader, PhoneTestGate } from '../lib/phone-runtime/read.js';
import type { DialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import type { PhoneScreeningConfig, PhoneStores } from '../lib/phone-screening/index.js';

/** 11:30 IST: inside the calling window. */
const NOW = new Date('2026-09-01T06:00:00.000Z');
/** 01:30 IST: outside it. */
const NIGHT = new Date('2026-09-14T20:00:00.000Z');
const GAP = 60;

function numberOn(line: string): DialableNumber {
  return Object.freeze({
    digest: `line:${line}`,
    toString: () => '[redacted]',
    toJSON: () => '[redacted]',
  }) as unknown as DialableNumber;
}

function config(): PhoneScreeningConfig {
  return {
    screeningEnabled: true,
    runtimeEnabled: true,
    dialMode: 'synthetic',
    dialAllowlist: [],
    dialScope: 'allowlist',
    slotSeconds: 1_800,
    reconnectBackoffSeconds: 120,
    infraDeferBackoffSeconds: 300,
    ringTimeoutSeconds: 45,
    leaseSeconds: 60,
    webhookMaxBytes: 65_536,
    webhookToleranceSeconds: 300,
  };
}

/** What the dial controller answers for a row. */
type Answer = { status: 'dialing' } | { status: 'refused'; refusal: string; detail?: string };
const DIALS: Answer = { status: 'dialing' };
const refusedBy = (detail: string): Answer => ({ status: 'refused', refusal: 'admission_refused', detail });
const NO_WORKER: Answer = { status: 'refused', refusal: 'worker_not_ready', detail: 'no_capacity' };

interface Row {
  readonly e: DuePhoneEngagement;
  answer: Answer;
  /** Seconds the dial takes (server start and ring), moving the clock. */
  readonly takes: number;
  /** false: `list_phone_due` leaves the row out (suppressed, paused, ...). */
  readonly dialable: boolean;
}

let seq = 0;
function row(id: string, over: Partial<DuePhoneEngagement> & {
  answer?: Answer; takes?: number; dialable?: boolean;
} = {}): Row {
  seq += 1;
  const { answer, takes, dialable, ...e } = over;
  return {
    e: {
      engagementId: id,
      state: 'eligible',
      candidateId: `c-${id}`,
      roleId: 'role-1',
      sessionId: null,
      nextEligibleAt: null,
      noAnswerAttempts: 0,
      updatedAt: new Date(NOW.getTime() - 100_000_000 + seq * 1_000).toISOString(),
      ...e,
    },
    answer: answer ?? DIALS,
    takes: takes ?? 0,
    dialable: dialable ?? true,
  };
}
const first = (id: string, over: Parameters<typeof row>[1] = {}): Row => row(id, over);
const redial = (id: string, over: Parameters<typeof row>[1] = {}): Row => row(id, { noAnswerAttempts: 1, ...over });
const callback = (id: string, over: Parameters<typeof row>[1] = {}): Row => row(id, { state: 'scheduled', ...over });
const reconnect = (id: string, over: Parameters<typeof row>[1] = {}): Row => row(id, { state: 'reconnecting', ...over });
const many = (make: (id: string) => Row, prefix: string, n: number): Row[] =>
  Array.from({ length: n }, (_, i) => make(`${prefix}${i + 1}`));

interface World {
  deps: PhoneDueDeps;
  /** The clock every dial and every gap check reads. */
  now: number;
  readonly offered: string[];
  readonly numberReads: string[][];
  readonly sessions: string[];
  readonly dueReads: number[];
  readonly callbackReads: Array<Parameters<NonNullable<PhoneRuntimeReader['listDueCallbacks']>>[0]>;
  readonly dialableChecks: string[];
  run(limit?: number): Promise<PhoneDueResult>;
}

/**
 * `queue` is the main due list in its order. The separate call-back read finds
 * every `scheduled` row of it, unless `callbacks` says otherwise.
 */
function world(queue: readonly Row[], opts: {
  callbacks?: readonly Row[] | 'throws' | 'absent';
  pace?: PhoneDialPace;
  urgent?: readonly Row[];
  gate?: PhoneTestGate;
  halted?: boolean;
  dialableMode?: boolean;
  hold?: boolean;
  dialableCheckThrows?: boolean;
} = {}): World {
  const separate = Array.isArray(opts.callbacks)
    ? opts.callbacks as readonly Row[]
    : queue.filter((r) => r.e.state === 'scheduled');
  const all = new Map([...queue, ...separate, ...(opts.urgent ?? [])].map((r) => [r.e.engagementId, r]));
  const byCandidate = new Map([...all.values()].map((r) => [r.e.candidateId, r]));
  const w = {
    now: NOW.getTime(),
    offered: [] as string[],
    numberReads: [] as string[][],
    sessions: [] as string[],
    dueReads: [] as number[],
    callbackReads: [] as World['callbackReads'],
    dialableChecks: [] as string[],
  };

  const reader: PhoneRuntimeReader = {
    ...(opts.gate === undefined ? {} : { activeTestGate: async () => opts.gate ?? null }),
    async listDueEngagements(input) {
      w.dueReads.push(input.limit);
      return queue
        .filter((r) => input.onlyEngagementId === undefined || r.e.engagementId === input.onlyEngagementId)
        .slice(0, input.limit).map((r) => r.e);
    },
    ...(opts.callbacks === 'absent' ? {} : {
      async listDueCallbacks(input: World['callbackReads'][number]) {
        w.callbackReads.push(input);
        if (opts.callbacks === 'throws') throw new Error('phone_runtime_due_read_error');
        return separate
          .filter((r) => input.onlyEngagementId === undefined || r.e.engagementId === input.onlyEngagementId)
          .slice(0, input.limit).map((r) => r.e);
      },
    }),
    async listDialableNumbers(input) {
      w.numberReads.push([...input.candidateIds]);
      return new Map(input.candidateIds
        .filter((id) => byCandidate.has(id))
        .map((id) => [id, numberOn(id)]));
    },
    async findSessionForEngagement() { return null; },
    async findReusableSession() { return null; },
    async countLiveEngagements() { throw new Error('unexpected'); },
    async engagementOwningSession() { throw new Error('unexpected'); },
    async readSessionForReuse() { throw new Error('unexpected'); },
    consent: {
      async latestConsentRecord() { return null; },
      async activeConsentTemplate() { return null; },
    },
  };

  const halted = opts.halted === true || opts.gate !== undefined;
  const deps: PhoneDueDeps = {
    config: config(),
    reader,
    stores: {
      async backlog() {
        return {
          status: 'ok',
          admission: halted
            ? { controlPresent: true, halted: true, haltReason: 'operator_pause' }
            : { controlPresent: true, halted: false, haltReason: null },
        } as Awaited<ReturnType<PhoneStores['backlog']>>;
      },
    },
    sessions: {
      async ensureSession(input) {
        w.sessions.push(input.engagementId);
        return `session-${input.engagementId}`;
      },
    },
    dialer: {
      async dial(input) {
        w.offered.push(input.engagementId);
        const r = all.get(input.engagementId)!;
        w.now += r.takes * 1_000;
        return r.answer;
      },
    },
    async liveAppointmentStart() { return new Date(NOW.getTime() - 60_000).toISOString(); },
    ...(opts.hold === true ? { holdPhoneParsing: () => true } : {}),
    ...(opts.pace === undefined ? {} : { pace: opts.pace }),
    ...(opts.urgent === undefined ? {} : {
      listCallNowDue: async () => opts.urgent!.map((r) => r.e),
    }),
    ...(opts.dialableMode !== true ? {} : {
      modes: { gate: 'backlog', read: 'dialable' } as const,
      async listDialableDue(input: Parameters<PhoneRuntimeReader['listDueEngagements']>[0]) {
        if (input.onlyEngagementId !== undefined) {
          w.dialableChecks.push(input.onlyEngagementId);
          if (opts.dialableCheckThrows === true) throw new Error('phone_runtime_due_read_error');
          const r = all.get(input.onlyEngagementId);
          return r !== undefined && r.dialable ? [r.e] : [];
        }
        w.dueReads.push(input.limit);
        return queue.filter((r) => r.dialable).slice(0, input.limit).map((r) => r.e);
      },
    }),
  };
  return Object.assign(w, {
    deps,
    run(this: void, limit = 3) {
      return runPhoneDuePass(deps, { now: new Date(w.now), limit, clock: () => new Date(w.now) });
    },
  }) as unknown as World;
}

/** A clock whose stored last dial started `agoSec` before NOW (null = none). */
function paceAt(agoSec: number | null, gapSec = GAP): PhoneDialPace {
  const at = agoSec === null ? null : new Date(NOW.getTime() - agoSec * 1_000).toISOString();
  return createPhoneDialPace({ gapSec, readLastDialStart: async () => at });
}
/** Closed at NOW: the last dial started one second ago. */
const closed = (): PhoneDialPace => paceAt(1);
/** Open at NOW: nothing was ever dialled. */
const open = (): PhoneDialPace => paceAt(null);

// ── 1. Due call-backs first ──────────────────────────────────────────────

describe('due call-backs are read on their own and offered first', () => {
  /**
   * `ahead` is where one more scheduled row can be put in front of the
   * call-back later (an inbound-only call-back, for example).
   */
  async function behindHeldRows(ahead: readonly Row[] = []) {
    const target = callback('booked');
    const w = world([...many(first, 'import', 200), ...ahead, target], { pace: closed() });
    const result = await w.run();
    return { w, result, target };
  }

  it('a call-back behind 200 held rows is dialled in the same pass', async () => {
    const { w, result, target } = await behindHeldRows();
    expect(w.offered).toEqual([target.e.engagementId]);
    expect(result.dialing).toBe(1);
    expect(result.skipped[PHONE_DUE_HELD]).toBe(3);
    expect(w.dueReads).toEqual([3]);
  });

  it('...and with another scheduled row in front of it', async () => {
    const { w, target } = await behindHeldRows([callback('ahead')]);
    expect(w.offered).toEqual(['ahead', target.e.engagementId]);
  });

  it('with the gap off a call-back behind a 200-row import goes before the import', async () => {
    const w = world([...many(first, 'import', 200), callback('booked')]);
    const result = await w.run();
    expect(w.offered).toEqual(['booked', 'import1', 'import2']);
    expect(result.offered).toBe(3); // the pass budget is unchanged
  });

  it('order: urgent, then reconnects, then call-backs, then first calls and re-dials', async () => {
    const w = world([reconnect('r'), first('i'), redial('n'), callback('cb')], { urgent: [first('u')] });
    await w.run(10);
    expect(w.offered).toEqual(['u', 'r', 'cb', 'i', 'n']);
  });

  it('a row both reads return is offered once', async () => {
    const w = world([callback('cb'), first('i')]);
    const result = await w.run();
    expect(w.offered).toEqual(['cb', 'i']);
    expect(result.examined).toBe(2);
  });

  it('a row the WIDER read returns again is offered once', async () => {
    const w = world([...many((id) => first(id, { answer: refusedBy('suppressed') }), 'i', 3), callback('cb')]);
    await w.run();
    expect(w.dueReads).toEqual([3, phoneDueReadWindow(3)]);
    expect(w.offered.filter((id) => id === 'cb')).toEqual(['cb']);
  });

  it('the wider read waits for the gap: made when it is open, not while it is closed', async () => {
    const refused = (): Row[] => many((id) => first(id, { answer: refusedBy('suppressed') }), 'i', 8);
    const open = world(refused(), { pace: paceAt(null) });
    await open.run();
    expect(open.dueReads).toEqual([3, phoneDueReadWindow(3)]);

    const shut = world(refused(), { pace: closed() });
    const result = await shut.run();
    expect(shut.dueReads).toEqual([3]);
    expect(result.skipped).toEqual({ [PHONE_DUE_HELD]: 3 });
  });

  it('...but it is still made while the gap is closed when the call-back read failed: the main list is all there is', async () => {
    const w = world([...many(first, 'i', 5), callback('cb')], { pace: closed(), callbacks: 'throws' });
    await w.run();
    expect(w.dueReads).toEqual([3, phoneDueReadWindow(3)]);
    expect(w.offered).toEqual(['cb']);
  });

  it('one offer per person per pass still holds: the call-back wins over their first call', async () => {
    const w = world([first('new', { candidateId: 'p' }), callback('cb', { candidateId: 'p' })]);
    const result = await w.run();
    expect(w.offered).toEqual(['cb']);
    expect(result.skipped).toEqual({ candidate_already_offered: 1 });
  });

  it('undialable call-backs do not block a dialable one: the dialable read answers for each', async () => {
    const bad = many((id) => callback(id, { dialable: false }), 'bad', 20);
    const w = world([...bad, callback('good'), ...many(first, 'i', 5)], { dialableMode: true });
    const result = await w.run();
    // The main list, read first, held `good`: only the 20 others were asked about.
    expect(w.dialableChecks).toHaveLength(20);
    expect(w.offered).toEqual(['good', 'i1', 'i2']);
    expect(result.refusals).toEqual({});
    // An undialable row cost no number, no session and no admission.
    expect(w.sessions).toEqual(['good', 'i1', 'i2']);
    expect(w.numberReads.flat().filter((c) => c.startsWith('c-bad'))).toEqual([]);
  });

  it('...and when only admission can say so (the legacy read), refusals do not use the budget up', async () => {
    const bad = many((id) => callback(id, { answer: refusedBy('suppressed') }), 'bad', 20);
    const w = world([first('i'), ...bad, callback('good')]);
    const result = await w.run();
    expect(w.offered.slice(-2)).toEqual(['good', 'i']);
    expect(result.dialing).toBe(2);
    expect(result.refusals).toEqual({ 'admission_refused:suppressed': 20 });
  });

  it('...and when the dialable read lets them through but admission refuses them every time', async () => {
    const bad = many((id) => callback(id, { answer: refusedBy('ingestion_not_ready') }), 'bad', 10);
    const w = world(many(first, 'i', 3), { callbacks: [...bad, callback('good')], dialableMode: true });
    const result = await w.run();
    expect(w.offered).toContain('good');
    expect(w.offered.indexOf('good')).toBeLessThan(w.offered.indexOf('i1'));
    expect(result.dialing).toBe(3);
  });

  it('a full lane is still not asked again for every call-back', async () => {
    const w = world(many((id) => callback(id, { answer: refusedBy('at_capacity') }), 'cb', 20));
    const result = await w.run();
    expect(result.offered).toBe(3);
  });

  it('a failing dialable check leaves the row to admission, and is not asked again in the pass', async () => {
    const w = world(many(first, 'i', 3), {
      callbacks: [callback('a'), callback('b')], dialableMode: true, dialableCheckThrows: true,
    });
    await w.run();
    expect(w.offered.slice(0, 2)).toEqual(['a', 'b']);
    expect(w.dialableChecks).toEqual(['a']);
  });

  it('if the separate read fails the pass runs as it did before it existed', async () => {
    const rows = (): Row[] => [first('a'), callback('cb'), first('b'), first('c')];
    let told = 0;
    const failing = world(rows(), { callbacks: 'throws' });
    failing.deps = { ...failing.deps, onCallbackReadFailed: () => { told += 1; throw new Error('sink'); } };
    const broken = await runPhoneDuePass(failing.deps, { now: NOW, limit: 3, clock: () => NOW });
    const before = world(rows(), { callbacks: 'absent' });
    expect(broken).toEqual(await before.run());
    expect(failing.offered).toEqual(before.offered);
    expect(told).toBe(1);
  });

  it('the halt, the closed hours, the test gate and the phone_parsing hold apply to it', async () => {
    const haltedLane = world([callback('cb')], { halted: true });
    expect((await haltedLane.run()).status).toBe('halted');
    expect(haltedLane.callbackReads).toEqual([]);

    const night = world([callback('cb')]);
    night.now = NIGHT.getTime();
    await night.run();
    expect(night.callbackReads).toEqual([]);
    expect(night.offered).toEqual([]);

    const gate = { id: 'g', candidateId: 'c-mine', engagementId: 'mine', expiresAt: '2026-09-01T07:00:00Z' };
    const gated = world([callback('other'), callback('mine')], { gate });
    await gated.run();
    expect(gated.callbackReads.map((r) => r.onlyEngagementId)).toEqual(['mine']);
    expect(gated.offered).toEqual(['mine']);

    const held = world([callback('cb')], { hold: true });
    await held.run();
    expect(held.callbackReads[0].excludePhoneParsing).toBe(true);
    expect(world([]).callbackReads).toEqual([]);
  });

  it('with no due call-back the pass is exactly the old one, with or without the read', async () => {
    const rows = (): Row[] => [reconnect('r'), ...many(first, 'i', 2), redial('n'), first('z')];
    const withRead = world(rows());
    const without = world(rows(), { callbacks: 'absent' });
    expect(await withRead.run()).toEqual(await without.run());
    for (const key of ['offered', 'numberReads', 'sessions', 'dueReads'] as const) {
      expect(withRead[key]).toEqual(without[key]);
    }
  });
});

// ── 2. The gap ───────────────────────────────────────────────────────────

describe('the gap holds first calls and re-dials only', () => {
  it('a closed gap: ordinary rows are held, with no number, no session and no offer', async () => {
    const w = world([first('i'), redial('n')], { pace: closed() });
    const result = await w.run();
    expect(result).toMatchObject({ examined: 2, offered: 0, dialing: 0, refusals: {} });
    expect(result.skipped).toEqual({ [PHONE_DUE_HELD]: 2 });
    expect(w.numberReads.flat()).toEqual([]);
    expect(w.sessions).toEqual([]);
  });

  it('reconnects pass, wherever they stand', async () => {
    const w = world([first('i'), reconnect('r'), redial('n')], { pace: closed() });
    await w.run();
    expect(w.offered).toEqual(['r']);
    expect(w.numberReads).toEqual([['c-r']]);
  });

  it('an urgent row is dialled while the gap is closed', async () => {
    const w = world([first('i')], { pace: closed(), urgent: [first('pressed1')] });
    const result = await w.run();
    expect(w.offered).toEqual(['pressed1']);
    expect(result.skipped).toEqual({ [PHONE_DUE_HELD]: 1 });
  });

  it('two ordinary dials in one pass respect the gap, and no number is read for the second', async () => {
    const w = world([first('a', { takes: 22 }), first('b'), first('c')], { pace: open() });
    const result = await w.run();
    expect(w.offered).toEqual(['a']);
    expect(w.numberReads.flat()).toEqual(['c-a']);
    expect(result.skipped).toEqual({ [PHONE_DUE_HELD]: 2 });
  });

  it('a dial that took longer than the gap leaves it open again', async () => {
    const w = world([first('a', { takes: GAP }), first('b')], { pace: open() });
    await w.run();
    expect(w.offered).toEqual(['a', 'b']);
  });

  it('a call-back dialled in the same pass closes the gap for the first call behind it', async () => {
    const w = world([callback('cb', { takes: 22 }), first('i')], { pace: open() });
    const result = await w.run();
    expect(w.offered).toEqual(['cb']);
    expect(w.sessions).toEqual(['cb']);
    expect(w.numberReads.flat()).toEqual(['c-cb']);
    expect(result.skipped).toEqual({ [PHONE_DUE_HELD]: 1 });
  });

  it('it is checked again just before the offer: an urgent dial in between closes it', async () => {
    // `b` is held late, so its person's one offer is free for their reconnect.
    const w = world([
      first('a', { takes: GAP }), first('b', { candidateId: 'p' }), reconnect('r', { candidateId: 'p' }),
    ], { pace: open(), urgent: [first('u')] });
    // The urgent row appears only once `a` has been dialled.
    const urgent = w.deps.listCallNowDue!;
    const deps: PhoneDueDeps = {
      ...w.deps, listCallNowDue: async (input) => (w.offered.length === 0 ? [] : urgent(input)),
    };
    const result = await runPhoneDuePass(deps, { now: NOW, limit: 3, clock: () => new Date(w.now) });
    expect(w.offered).toEqual(['a', 'u', 'r']);
    expect(w.sessions).toEqual(['a', 'u', 'r']);
    expect(result.skipped).toEqual({ [PHONE_DUE_HELD]: 1 });
  });

  it('a held row does not use up its person\'s one offer', async () => {
    const w = world([
      first('i', { candidateId: 'p' }), reconnect('r', { candidateId: 'p' }),
    ], { pace: closed() });
    await w.run();
    expect(w.offered).toEqual(['r']);
  });

  it('the gap is measured from the start of the last dial', async () => {
    for (const [ago, offered] of [[GAP - 1, []], [GAP, ['i']]] as const) {
      const w = world([first('i')], { pace: paceAt(ago) });
      await w.run();
      expect(w.offered, `${ago} s after the last start`).toEqual(offered);
    }
  });
});

// ── 3. What starts the clock ─────────────────────────────────────────────

describe('the clock', () => {
  it.each([
    ['worker_not_ready (a put-back)', NO_WORKER],
    ['state_not_admissible', refusedBy('state_not_admissible')],
    ['candidate_call_in_flight', refusedBy('candidate_call_in_flight')],
  ])('%s does not use the gap', async (_name, answer) => {
    const pace = open();
    const w = world([first('refused', { answer }), first('next')], { pace });
    await w.run();
    // The gap is still open: the next pass (and, for a row refusal, this one) dials.
    if (answer === NO_WORKER) {
      expect(w.offered).toEqual(['refused']);
      expect(pace.closed(w.now)).toBe(false);
      const after = world([first('next')], { pace });
      await after.run();
      expect(after.offered).toEqual(['next']);
    } else {
      expect(w.offered).toEqual(['refused', 'next']);
    }
  });

  it('every exempt dial restarts it, and so does a dial the provider refused', async () => {
    const cases: ReadonlyArray<readonly [string, World, PhoneDialPace]> = (
      [
        ['call-back', [callback('x')], undefined],
        ['reconnect', [reconnect('x')], undefined],
        ['urgent', [], [first('x')]],
        ['provider failure', [first('x', { answer: { status: 'refused', refusal: 'originate_failed' } })], undefined],
      ] as ReadonlyArray<readonly [string, Row[], Row[] | undefined]>
    ).map(([name, rows, urgent]) => {
      const pace = open();
      return [name, world(rows, { pace, ...(urgent === undefined ? {} : { urgent }) }), pace] as const;
    });
    for (const [name, w, pace] of cases) {
      await w.run();
      expect(w.offered, name).toEqual(['x']);
      expect(pace.closed(NOW.getTime() + (GAP - 1) * 1_000), name).toBe(true);
      expect(pace.closed(NOW.getTime() + GAP * 1_000), name).toBe(false);
    }
  });

  it('a restart keeps the clock: a new process reads the last dial', async () => {
    const w = world([first('i')], { pace: paceAt(20) });
    await w.run();
    expect(w.offered).toEqual([]);
  });

  it('it is read once on every pass, and never while halted or outside the calling hours', async () => {
    let reads = 0;
    const pace = createPhoneDialPace({ gapSec: GAP, readLastDialStart: async () => { reads += 1; return null; } });
    const w = world([], { pace });
    await w.run();
    await w.run();
    expect(reads).toBe(2);
    w.now = NIGHT.getTime();
    await w.run();
    await world([first('i')], { pace, halted: true }).run();
    expect(reads).toBe(2);
  });

  it('a failed read with no dial in memory holds one gap from the FIRST failure, then goes on', async () => {
    let failures = 0;
    const pace = createPhoneDialPace({
      gapSec: GAP,
      readLastDialStart: async () => { throw new Error('phone_runtime_last_dial_read_error'); },
      onReadFailed: () => { failures += 1; throw new Error('sink'); },
    });
    const w = world([first('i')], { pace });
    for (const at of [0, 30, GAP - 1]) {
      w.now = NOW.getTime() + at * 1_000;
      await w.run();
      expect(w.offered, `${at} s`).toEqual([]);
    }
    w.now = NOW.getTime() + GAP * 1_000;
    await w.run();
    expect(w.offered).toEqual(['i']);
    expect(failures).toBe(4);
  });

  it('a failed read uses the process\'s own memory of its last dial', async () => {
    const pace = createPhoneDialPace({
      gapSec: GAP, readLastDialStart: async () => { throw new Error('phone_runtime_last_dial_read_error'); },
    });
    pace.noteDial(NOW.getTime() - 40_000);
    await pace.refresh(NOW.getTime());
    expect(pace.closed(NOW.getTime() + 19_000)).toBe(true);
    expect(pace.closed(NOW.getTime() + 20_000)).toBe(false);
  });

  it('a read that works again ends the failure: the next failure starts its own hold', async () => {
    let fail = true;
    const pace = createPhoneDialPace({
      gapSec: GAP, readLastDialStart: async () => { if (fail) throw new Error('x'); return null; },
    });
    await pace.refresh(NOW.getTime());
    expect(pace.closed(NOW.getTime())).toBe(true);
    fail = false;
    await pace.refresh(NOW.getTime() + 1_000);
    expect(pace.closed(NOW.getTime() + 1_000)).toBe(false);
    fail = true;
    const later = NOW.getTime() + 600_000;
    await pace.refresh(later);
    expect(pace.closed(later + (GAP - 1) * 1_000)).toBe(true);
    expect(pace.closed(later + GAP * 1_000)).toBe(false);
  });

  it('an unreadable stored time is a failed read, and a time far in the future never holds for ever', async () => {
    const garbage = createPhoneDialPace({ gapSec: GAP, readLastDialStart: async () => 'not a time' });
    await garbage.refresh(NOW.getTime());
    expect(garbage.closed(NOW.getTime())).toBe(true);
    expect(garbage.closed(NOW.getTime() + GAP * 1_000)).toBe(false);
    expect((await (async () => { const p = paceAt(-86_400); await p.refresh(NOW.getTime()); return p; })())
      .closed(NOW.getTime())).toBe(false);
    // A small skew between clocks still holds.
    const skewed = paceAt(-2);
    await skewed.refresh(NOW.getTime());
    expect(skewed.closed(NOW.getTime())).toBe(true);
  });
});

// ── 4. No free server ────────────────────────────────────────────────────

describe('the first worker_not_ready ends the ordinary queue, only with the gap on', () => {
  const rows = (): Row[] => many((id) => first(id, { answer: NO_WORKER }), 'i', 5);

  it('gap on: one put-back, then the pass stops', async () => {
    const w = world(rows(), { pace: open() });
    const result = await w.run();
    expect(w.offered).toEqual(['i1']);
    expect(result.refusals).toEqual({ worker_not_ready: 1 });
  });

  it('gap on: a call-back that got no server ends it too', async () => {
    const w = world([callback('cb', { answer: NO_WORKER }), callback('cb2'), first('i')], { pace: open() });
    await w.run();
    expect(w.offered).toEqual(['cb']);
  });

  it('gap off: as today, every offer of the budget is tried', async () => {
    const w = world(rows());
    await w.run();
    expect(w.offered).toEqual(['i1', 'i2', 'i3']);
  });
});

// ── 5. The alarm, the code and the line ──────────────────────────────────

describe('held passes and the "nobody is being called" alarm', () => {
  it('a provider failure with the gap on still raises the alarm', async () => {
    const pace = open();
    const w = world([first('i', { answer: { status: 'refused', refusal: 'originate_failed' } })], { pace });
    const tracker = createPhoneDueStarvationTracker(1_800);
    let raised = 0;
    let heldPasses = 0;
    // 40 minutes, a pass every 10 s: one failed call a minute, held passes between.
    for (let at = 0; at <= 2_400; at += 10) {
      w.now = NOW.getTime() + at * 1_000;
      const result = await w.run();
      if (phoneDueHeldNobodyDialled(result)) { heldPasses += 1; continue; }
      if (tracker.observe(result, w.now).alarmRaised) raised += 1;
    }
    expect(heldPasses).toBeGreaterThan(150);
    expect(raised).toBe(1);
    // CONTROL: showing the held passes to the tracker is what switched it off.
    const naive = createPhoneDueStarvationTracker(1_800);
    naive.observe({ ...EMPTY, examined: 1, refusals: { originate_failed: 1 } }, 0);
    naive.observe({ ...EMPTY, examined: 1, skipped: { [PHONE_DUE_HELD]: 1 } }, 1);
    expect(naive.state().starving).toBe(false);
  });

  const EMPTY: PhoneDueResult = {
    status: 'ok', examined: 0, offered: 0, dialing: 0, skipped: {}, refusals: {},
  };

  it('only a pass that held rows, dialled nobody and saw no fault is kept from the tracker', () => {
    const held = { [PHONE_DUE_HELD]: 4 };
    expect(phoneDueHeldNobodyDialled({ ...EMPTY, examined: 4, skipped: held })).toBe(true);
    expect(phoneDueHeldNobodyDialled({ ...EMPTY, examined: 5, skipped: { ...held, appointment_not_due: 1 } })).toBe(true);
    // A dial, a fault, or nothing held: shown, as every pass is today.
    expect(phoneDueHeldNobodyDialled({ ...EMPTY, examined: 5, dialing: 1, skipped: held })).toBe(false);
    expect(phoneDueHeldNobodyDialled({ ...EMPTY, examined: 5, skipped: { ...held, no_session: 1 } })).toBe(false);
    expect(phoneDueHeldNobodyDialled({ ...EMPTY, examined: 5, skipped: held, refusals: { worker_not_ready: 1 } })).toBe(false);
    expect(phoneDueHeldNobodyDialled(EMPTY)).toBe(false);
    expect(phoneDueHeldNobodyDialled({ ...EMPTY, status: 'halted' })).toBe(false);
  });

  it('the skip code is classed benign, and the log line is counts the logger accepts', () => {
    expect(PHONE_DUE_CODE_CLASS[PHONE_DUE_HELD]).toBe('benign');
    const line = phoneDueHeldSummary(900, 999_999_999_999, 12, 3);
    expect(line).toBe('gap.900:held.999999:of12:di3');
    expect(line).toMatch(/^[a-zA-Z0-9_:.\-]{1,64}$/);
    expect(line).not.toMatch(/\d{10,}/);
  });
});

// ── 6. The setting ───────────────────────────────────────────────────────

describe('PHONE_DIAL_MIN_GAP_SEC', () => {
  const load = (v?: string): number =>
    loadPhoneDialMinGapSec((v === undefined ? {} : { PHONE_DIAL_MIN_GAP_SEC: v }) as NodeJS.ProcessEnv);

  it('missing, 0 or malformed is off; a value is clamped', () => {
    for (const off of [undefined, '', '0', 'fast', '-5', '4.5']) expect(load(off), String(off)).toBe(0);
    expect(load(' 54 ')).toBe(54);
    expect(load('999999')).toBe(PHONE_DIAL_MIN_GAP_BOUNDS.max);
  });
});
