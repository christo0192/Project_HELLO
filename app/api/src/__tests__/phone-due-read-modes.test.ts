/**
 * M045 S5a — the due pass's two new read modes, twinned against today's.
 *
 *   PHONE_DUE_GATE_MODE=gate      the halt and the test gate from one
 *                                 `phone_due_gate` read, not `phone_backlog`
 *                                 plus `phone_test_gates`;
 *   PHONE_DUE_READ_MODE=dialable  the due rows from `list_phone_due`, which
 *                                 drops rows admission (or the pass itself)
 *                                 would refuse, evaluated live.
 *
 * The fake world below models the SQL contract the way
 * `app/supabase/tests/m045_phone_due_assert.sql` proves it on real Postgres:
 * the dialable read is the legacy read minus every row whose blocking cause
 * holds NOW (no mark, no state), in the same order. What is pinned here is
 * what the TypeScript pass does with it: for the same world, the rows DIALLED
 * per pass, and their order, are identical in both modes across several
 * passes as causes clear; the 2026-12-10 head of ten undialable rows dials
 * the dialable one behind it in both; the `next_eligible_at = now()` lever
 * dials within one pass in both; the halt decision is identical in both gate
 * modes for every control-row and test-gate state, and fails closed.
 */

import { describe, it, expect } from 'vitest';
import {
  runPhoneDuePass,
  phoneDueDiagSummary,
  type PhoneDueDeps,
  type PhoneDueResult,
} from '../lib/phone-runtime/due-loop.js';
import type { DuePhoneEngagement, PhoneRuntimeReader, PhoneTestGate } from '../lib/phone-runtime/read.js';
import { createPhoneDueRpcReader, type PhoneDueGateAnswer } from '../lib/phone-runtime/due-read.js';
import {
  loadPhoneDueModes,
  PHONE_DUE_MODES_DEFAULT,
  type PhoneDueModes,
} from '../lib/phone-runtime/config.js';
import type { DialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import type { PhoneScreeningConfig, PhoneStores } from '../lib/phone-screening/index.js';

/** 11:30 IST: inside the calling window. */
const NOW = new Date('2026-09-01T06:00:00.000Z');

function iso(offsetSeconds: number, from: Date = NOW): string {
  return new Date(from.getTime() + offsetSeconds * 1_000).toISOString();
}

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

/**
 * Why a row cannot dial now, or null when it can. Each is a cause the SQL
 * evaluates live; `ingestion` is admission's STARVING refusal, which the
 * dialable read deliberately keeps (so the starvation alarm still sees it).
 */
type Cause =
  | 'suppressed' | 'paused' | 'consent' | 'terminal_app' | 'budget' | 'phone_invalid'
  | 'daily' | 'in_flight' | 'later' | 'stranded' | 'ingestion';

interface Row {
  e: DuePhoneEngagement;
  cause: Cause | null;
  /** Gone from the due set (dialled: the engagement left `eligible`). */
  gone: boolean;
}

const ADMISSION_DETAIL: Partial<Record<Cause, string>> = {
  suppressed: 'suppressed',
  paused: 'mapping_not_enabled',
  consent: 'consent_missing',
  terminal_app: 'application_terminal',
  budget: 'no_answer_budget_exhausted',
  phone_invalid: 'phone_invalid',
  daily: 'daily_attempt_exists',
  in_flight: 'candidate_call_in_flight',
  ingestion: 'ingestion_not_ready',
};

let seq = 0;
function row(id: string, cause: Cause | null, over: Partial<DuePhoneEngagement> = {}): Row {
  seq += 1;
  const base: DuePhoneEngagement = {
    engagementId: id,
    state: cause === 'later' ? 'scheduled' : cause === 'stranded' ? 'reconnecting' : 'eligible',
    candidateId: `c-${id}`,
    roleId: 'role-1',
    sessionId: cause === 'stranded' ? `s-${id}` : null,
    nextEligibleAt: null,
    noAnswerAttempts: 0,
    updatedAt: iso(-100_000 + seq),
  };
  return { e: { ...base, ...over }, cause, gone: false };
}

/** Due by the clock, as both reads' SQL clock filters say. */
function dueByClockNow(r: Row, now: Date): boolean {
  if (r.e.state === 'reconnecting') return true;
  return r.e.nextEligibleAt === null || Date.parse(r.e.nextEligibleAt) <= now.getTime();
}

/** The SQL contract of `phone_due_row_dialable`: blocked rows leave, starving ones stay. */
function canDialNow(r: Row): boolean {
  return r.cause === null || r.cause === 'ingestion';
}

/**
 * The SQL contract of `phone_due_sibling_blocked`: a row is held back while an
 * earlier due engagement of the same person, one the legacy pass would claim
 * (not a predicted paused mapping, not an appointment still ahead), is dropped.
 */
function siblingBlocked(r: Row, due: readonly Row[]): boolean {
  const at = due.indexOf(r);
  return due.slice(0, at).some((a) => a.e.candidateId === r.e.candidateId
    && a.cause !== 'paused' && a.cause !== 'later' && !canDialNow(a));
}

interface Trace {
  dialled: string[];
  offered: string[];
  legacyReads: number;
  dialableReads: number;
  mappingAsks: number;
  backlogReads: number;
  gateTableReads: number;
  dueGateReads: number;
  fallbacks: string[];
}

function deps(
  rows: Row[],
  modes: PhoneDueModes | undefined,
  trace: Trace,
  opts: {
    lane?: 'at_capacity';
    gate?: PhoneTestGate | null;
    control?: { controlPresent: boolean; halted: boolean; haltReason: string | null };
    gateThrows?: boolean;
    withDueReaders?: boolean;
    /** The dialable read fails on these call numbers (1 = the first read). */
    readThrowsOn?: readonly number[];
    backlogThrows?: boolean;
    legacyReadThrows?: boolean;
  } = {},
): PhoneDueDeps {
  const control = opts.control ?? { controlPresent: true, halted: false, haltReason: null };
  const byId = (id: string) => rows.find((r) => r.e.engagementId === id);
  const live = (now: string) => rows.filter((r) => !r.gone && dueByClockNow(r, new Date(now)));
  const reader: PhoneRuntimeReader = {
    async activeTestGate() {
      trace.gateTableReads += 1;
      return opts.gate ?? null;
    },
    async listDueEngagements(input) {
      trace.legacyReads += 1;
      if (opts.legacyReadThrows === true) throw new Error('phone_runtime_due_read_error');
      const scoped = live(input.nowIso)
        .filter((r) => input.onlyEngagementId === undefined || r.e.engagementId === input.onlyEngagementId);
      return scoped.slice(0, input.limit).map((r) => r.e);
    },
    async listDialableNumbers(input) {
      const out = new Map<string, DialableNumber>();
      for (const id of input.candidateIds) out.set(id, numberOn(id));
      return out;
    },
    async listMappingNotEnabled(input) {
      trace.mappingAsks += 1;
      return new Set(input.engagementIds.filter((id) => byId(id)?.cause === 'paused'));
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
  const withReaders = opts.withDueReaders !== false;
  return {
    config: config(),
    reader,
    stores: {
      async backlog() {
        trace.backlogReads += 1;
        if (opts.backlogThrows === true) throw new Error('phone_backlog_error');
        return { status: 'ok', admission: control } as Awaited<ReturnType<PhoneStores['backlog']>>;
      },
    },
    sessions: {
      async ensureSession(input) {
        return byId(input.engagementId)?.cause === 'stranded' ? null : `session-${input.engagementId}`;
      },
    },
    dialer: {
      async dial(input) {
        trace.offered.push(input.engagementId);
        if (opts.lane === 'at_capacity') {
          return { status: 'refused', refusal: 'admission_refused', detail: 'at_capacity' };
        }
        const r = byId(input.engagementId);
        const detail = r?.cause === null || r?.cause === undefined
          ? undefined
          : ADMISSION_DETAIL[r.cause];
        if (detail !== undefined) return { status: 'refused', refusal: 'admission_refused', detail };
        trace.dialled.push(input.engagementId);
        if (r !== undefined) r.gone = true;
        return { status: 'dialing' };
      },
    },
    async liveAppointmentStart(engagementId) {
      return byId(engagementId)?.cause === 'later' ? iso(3_600) : iso(-60);
    },
    ...(modes === undefined ? {} : { modes }),
    onFallback: (kind) => { trace.fallbacks.push(kind); },
    ...(withReaders
      ? {
        async dueGate(): Promise<PhoneDueGateAnswer> {
          trace.dueGateReads += 1;
          if (opts.gateThrows === true) throw new Error('phone_runtime_due_gate_error');
          return { ...control, testGate: opts.gate ?? null };
        },
        async listDialableDue(input: Parameters<PhoneRuntimeReader['listDueEngagements']>[0]) {
          trace.dialableReads += 1;
          if ((opts.readThrowsOn ?? []).includes(trace.dialableReads)) {
            throw new Error('phone_runtime_due_read_error');
          }
          const due = live(input.nowIso);
          const scoped = due.filter((r) => canDialNow(r) && !siblingBlocked(r, due))
            .filter((r) => input.onlyEngagementId === undefined || r.e.engagementId === input.onlyEngagementId);
          return scoped.slice(0, input.limit).map((r) => r.e);
        },
      }
      : {}),
  };
}

function trace(): Trace {
  return {
    dialled: [], offered: [], legacyReads: 0, dialableReads: 0, mappingAsks: 0,
    backlogReads: 0, gateTableReads: 0, dueGateReads: 0, fallbacks: [],
  };
}

const LEGACY: PhoneDueModes = PHONE_DUE_MODES_DEFAULT;
const DIALABLE: PhoneDueModes = { gate: 'backlog', read: 'dialable' };
const GATE: PhoneDueModes = { gate: 'gate', read: 'legacy' };
const BOTH: PhoneDueModes = { gate: 'gate', read: 'dialable' };

/** A fresh copy of a world, so both modes start from the same state. */
function clone(rows: Row[]): Row[] {
  return rows.map((r) => ({ e: { ...r.e }, cause: r.cause, gone: r.gone }));
}

/** Every refusal kind, with dialable rows in between. */
function mixedWorld(): Row[] {
  seq = 0;
  return [
    row('sup', 'suppressed'),
    row('d1', null),
    row('map', 'paused'),
    row('apt', 'later'),
    row('d2', null),
    row('dead', 'stranded'),
    row('con', 'consent'),
    row('d3', null),
    row('term', 'terminal_app'),
    row('bud', 'budget'),
    row('d4', null),
    row('ing', 'ingestion'),
    row('pin', 'phone_invalid'),
    row('d5', null),
    row('day', 'daily'),
    row('fly', 'in_flight'),
    row('d6', null),
  ];
}

describe('switches', () => {
  it('default to today; only the exact values turn anything on', () => {
    expect(loadPhoneDueModes({})).toEqual({ gate: 'backlog', read: 'legacy' });
    expect(loadPhoneDueModes({ PHONE_DUE_GATE_MODE: 'gate', PHONE_DUE_READ_MODE: 'dialable' }))
      .toEqual({ gate: 'gate', read: 'dialable' });
    for (const typo of ['Gate', 'GATE', 'on', 'true', '1', 'backlog', '']) {
      expect(loadPhoneDueModes({ PHONE_DUE_GATE_MODE: typo }).gate, typo).toBe('backlog');
    }
    for (const typo of ['Dialable', 'on', 'true', 'legacy', '']) {
      expect(loadPhoneDueModes({ PHONE_DUE_READ_MODE: typo }).read, typo).toBe('legacy');
    }
  });

  it('the default mode makes exactly today\'s reads and none of the new ones', async () => {
    for (const modes of [undefined, LEGACY]) {
      const t = trace();
      const result = await runPhoneDuePass(deps(mixedWorld(), modes, t), { now: NOW, limit: 10 });
      expect(result.status).toBe('ok');
      expect(t.dueGateReads).toBe(0);
      expect(t.dialableReads).toBe(0);
      expect(t.backlogReads).toBe(1);
      expect(t.gateTableReads).toBe(1);
      expect(t.legacyReads).toBeGreaterThanOrEqual(1);
    }
  });

  it('a mode switched on without its reader is today\'s read, never no read', async () => {
    const t = trace();
    await runPhoneDuePass(deps(mixedWorld(), BOTH, t, { withDueReaders: false }), { now: NOW, limit: 10 });
    expect(t.backlogReads).toBe(1);
    expect(t.gateTableReads).toBe(1);
    expect(t.legacyReads).toBeGreaterThanOrEqual(1);
  });
});

describe('dialable read: the same calls, in the same order, as today', () => {
  async function passes(modes: PhoneDueModes, world: Row[], steps: Array<(w: Row[]) => void>) {
    const dialledPerPass: string[][] = [];
    const results: PhoneDueResult[] = [];
    for (const step of steps) {
      step(world);
      const t = trace();
      results.push(await runPhoneDuePass(deps(world, modes, t), { now: NOW, limit: 10 }));
      dialledPerPass.push(t.dialled);
    }
    return { dialledPerPass, results };
  }

  const clear = (id: string) => (w: Row[]) => {
    const r = w.find((x) => x.e.engagementId === id);
    if (r !== undefined) r.cause = null;
  };
  const block = (id: string, cause: Cause) => (w: Row[]) => {
    const r = w.find((x) => x.e.engagementId === id);
    if (r !== undefined) r.cause = cause;
  };

  it('every refusal kind with dialable rows in between, across passes as causes clear', async () => {
    const steps: Array<(w: Row[]) => void> = [
      () => {},
      // Suppression lifted, the mapping re-enabled, the appointment reached.
      (w) => { clear('sup')(w); clear('map')(w); clear('apt')(w); },
      // Nothing changes: nobody new is called.
      () => {},
      // Consent granted; a dialled-earlier style block appears on another row.
      (w) => { clear('con')(w); clear('ing')(w); block('d7', 'suppressed')(w); },
      // Every remaining cause clears.
      (w) => { for (const r of w) if (r.cause !== null) r.cause = null; },
    ];
    const legacyWorld = mixedWorld();
    legacyWorld.push(row('d7', null));
    const dialableWorld = clone(legacyWorld);
    const bothWorld = clone(legacyWorld);
    const legacy = await passes(LEGACY, legacyWorld, steps);
    const dialable = await passes(DIALABLE, dialableWorld, steps);
    const both = await passes(BOTH, bothWorld, steps);

    expect(dialable.dialledPerPass).toEqual(legacy.dialledPerPass);
    expect(both.dialledPerPass).toEqual(legacy.dialledPerPass);
    // Sanity: the world really dialled, blocked and then released rows.
    expect(legacy.dialledPerPass[0]).toEqual(['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7']);
    expect(legacy.dialledPerPass[1]).toEqual(['sup', 'map', 'apt']);
    expect(legacy.dialledPerPass[2]).toEqual([]);
    expect(legacy.dialledPerPass[3]).toEqual(['con', 'ing']);
    expect(legacy.dialledPerPass[4].sort()).toEqual(
      ['bud', 'day', 'dead', 'fly', 'pin', 'term'].sort(),
    );
  });

  it('the dialable read offers only rows that can dial, and the starving one', async () => {
    const tl = trace();
    const td = trace();
    const legacy = await runPhoneDuePass(deps(mixedWorld(), LEGACY, tl), { now: NOW, limit: 10 });
    const dialable = await runPhoneDuePass(deps(mixedWorld(), DIALABLE, td), { now: NOW, limit: 10 });
    expect(td.dialled).toEqual(tl.dialled);
    // Today: every blocked row is examined, and most are offered and refused.
    expect(legacy.examined).toBe(17);
    expect(tl.offered.length).toBeGreaterThan(td.offered.length);
    // Dialable: the six callable rows plus the ingestion row admission refuses.
    expect(td.offered).toEqual(['d1', 'd2', 'd3', 'd4', 'ing', 'd5', 'd6']);
    expect(dialable.examined).toBe(7);
    expect(dialable.skipped).toEqual({});
    expect(dialable.refusals).toEqual({ 'admission_refused:ingestion_not_ready': 1 });
    // The diagnostic stays truthful: what the dialable read returned.
    expect(phoneDueDiagSummary(false, dialable.examined, dialable.offered, dialable.dialing))
      .toBe('gate.0:ex7:of7:di6');
    // The mapping prediction is not asked: the SQL already dropped those rows.
    expect(td.mappingAsks).toBe(0);
    expect(td.legacyReads).toBe(0);
    expect(td.dialableReads).toBe(1);
  });

  it('2026-12-10: ten undialable rows ahead of a dialable one dial it, in both modes', async () => {
    seq = 0;
    const head = (): Row[] => [
      row('p1', 'paused'), row('p2', 'paused'),
      ...Array.from({ length: 6 }, (_, i) => row(`a${i + 1}`, 'later')),
      row('r1', 'stranded'), row('r2', 'stranded'),
      row('go', null),
    ];
    for (const modes of [LEGACY, DIALABLE, BOTH]) {
      const t = trace();
      const result = await runPhoneDuePass(deps(head(), modes, t), { now: NOW, limit: 10 });
      expect(t.dialled, `${modes.gate}/${modes.read}`).toEqual(['go']);
      expect(result.dialing).toBe(1);
    }
    // And at the production limit of 3 too: legacy widens once, dialable needs not.
    for (const modes of [LEGACY, DIALABLE]) {
      const t = trace();
      await runPhoneDuePass(deps(head(), modes, t), { now: NOW, limit: 3 });
      expect(t.dialled, modes.read).toEqual(['go']);
    }
  });

  it('the manual lever: next_eligible_at = now() dials within one pass, in both modes', async () => {
    for (const modes of [LEGACY, DIALABLE, BOTH]) {
      seq = 0;
      const world = [row('lever', null, { nextEligibleAt: iso(3_600) })];
      const t1 = trace();
      await runPhoneDuePass(deps(world, modes, t1), { now: NOW, limit: 3 });
      expect(t1.dialled, `${modes.read}: not due yet`).toEqual([]);
      world[0]!.e = { ...world[0]!.e, nextEligibleAt: NOW.toISOString() };
      const t2 = trace();
      await runPhoneDuePass(deps(world, modes, t2), { now: NOW, limit: 3 });
      expect(t2.dialled, `${modes.read}: the next pass`).toEqual(['lever']);
    }
  });

  it('a lane-wide refusal (fleet at capacity) keeps its charge in both modes: no spin', async () => {
    seq = 0;
    const world = (): Row[] => Array.from({ length: 50 }, (_, i) => row(`z${i + 1}`, null));
    const tl = trace();
    const td = trace();
    const l = await runPhoneDuePass(deps(world(), LEGACY, tl, { lane: 'at_capacity' }), { now: NOW, limit: 3 });
    const d = await runPhoneDuePass(deps(world(), DIALABLE, td, { lane: 'at_capacity' }), { now: NOW, limit: 3 });
    expect(tl.offered).toEqual(['z1', 'z2', 'z3']);
    expect(td.offered).toEqual(tl.offered);
    expect(d.refusals).toEqual(l.refusals);
  });

  it('under a test gate the dialable read is not used: the gate\'s row goes to admission as today', async () => {
    seq = 0;
    const world = [row('g1', 'suppressed'), row('x', null)];
    const gate: PhoneTestGate = {
      id: 'gate-1', candidateId: 'c-g1', engagementId: 'g1', expiresAt: iso(600),
    };
    const t = trace();
    const result = await runPhoneDuePass(
      deps(world, BOTH, t, {
        gate,
        control: { controlPresent: true, halted: true, haltReason: 'operator_pause' },
      }),
      { now: NOW, limit: 3 },
    );
    expect(t.dialableReads).toBe(0);
    expect(t.legacyReads).toBe(1);
    expect(t.offered).toEqual(['g1']);
    expect(result.refusals).toEqual({ 'admission_refused:suppressed': 1 });
  });
});

describe('gate mode: the same halt decision as the backlog, fail closed', () => {
  const CONTROLS = [
    { controlPresent: true, halted: false, haltReason: null },
    { controlPresent: true, halted: true, haltReason: 'operator_pause' },
    { controlPresent: true, halted: true, haltReason: 'legal_hold' },
    { controlPresent: true, halted: true, haltReason: 'emergency_stop' },
    { controlPresent: false, halted: true, haltReason: 'halt_unreadable' },
  ];
  const GATES: Array<PhoneTestGate | null> = [
    null,
    { id: 'gate-1', candidateId: 'c-d1', engagementId: 'd1', expiresAt: iso(600) },
  ];

  it('for every control-row and test-gate state, both gate modes decide alike', async () => {
    for (const control of CONTROLS) {
      for (const gate of GATES) {
        const tb = trace();
        const tg = trace();
        const b = await runPhoneDuePass(deps(mixedWorld(), LEGACY, tb, { control, gate }), { now: NOW, limit: 10 });
        const g = await runPhoneDuePass(deps(mixedWorld(), GATE, tg, { control, gate }), { now: NOW, limit: 10 });
        const label = `${JSON.stringify(control)} gate=${gate !== null}`;
        expect(g, label).toEqual(b);
        expect(tg.dialled, label).toEqual(tb.dialled);
        // Gate mode: one read, and neither of today's two.
        expect(tg.dueGateReads, label).toBe(1);
        expect(tg.backlogReads, label).toBe(0);
        expect(tg.gateTableReads, label).toBe(0);
      }
    }
  });

});

describe('fallback: a failing switched-on read is today\'s read for that pass', () => {
  /** A client whose `rpc` answers what each test needs, for the real 0186 reader. */
  function client(answer: (name: string) => { data: unknown; error: unknown }) {
    return { rpc: async (name: string) => answer(name) } as never;
  }

  async function legacyRun(): Promise<{ result: PhoneDueResult; t: Trace }> {
    const t = trace();
    const result = await runPhoneDuePass(deps(mixedWorld(), LEGACY, t), { now: NOW, limit: 10 });
    return { result, t };
  }

  it('phone_due_gate throws: the pass reads the backlog and the gate table, and dials what legacy dials', async () => {
    const legacy = await legacyRun();
    const t = trace();
    const result = await runPhoneDuePass(deps(mixedWorld(), GATE, t, { gateThrows: true }), { now: NOW, limit: 10 });
    expect(result).toEqual(legacy.result);
    expect(t.dialled).toEqual(legacy.t.dialled);
    expect(t.fallbacks).toEqual(['gate']);
    expect(t.backlogReads).toBe(1);
    expect(t.gateTableReads).toBe(1);
  });

  it('phone_due_gate errors or answers something unreadable (the real reader): the same fallback', async () => {
    const legacy = await legacyRun();
    const answers: Array<{ data: unknown; error: unknown }> = [
      { data: null, error: { message: 'function does not exist' } },
      { data: null, error: null },
      { data: { status: 'ok' }, error: null },
      { data: { status: 'ok', admission: {}, test_gate: { id: 'g' } }, error: null },
      { data: 'garbage', error: null },
    ];
    for (const answer of answers) {
      const reader = createPhoneDueRpcReader(client(() => answer));
      const t = trace();
      const d = { ...deps(mixedWorld(), GATE, t), dueGate: (input: { now: Date }) => reader.dueGate(input) };
      const result = await runPhoneDuePass(d, { now: NOW, limit: 10 });
      const label = JSON.stringify(answer);
      expect(result, label).toEqual(legacy.result);
      expect(t.dialled, label).toEqual(legacy.t.dialled);
      expect(t.fallbacks, label).toEqual(['gate']);
    }
  });

  it('after a gate fallback, a failing backlog read still halts (fail closed, as today)', async () => {
    const t = trace();
    const result = await runPhoneDuePass(
      deps(mixedWorld(), GATE, t, { gateThrows: true, backlogThrows: true }), { now: NOW, limit: 10 },
    );
    expect(result.status).toBe('halted');
    expect(t.offered).toEqual([]);
    expect(t.fallbacks).toEqual(['gate']);
  });

  it('list_phone_due throws: the pass makes the legacy read (and the mapping prediction) and dials what legacy dials', async () => {
    const legacy = await legacyRun();
    const t = trace();
    const result = await runPhoneDuePass(deps(mixedWorld(), DIALABLE, t, { readThrowsOn: [1] }), { now: NOW, limit: 10 });
    expect(result).toEqual(legacy.result);
    expect(t.dialled).toEqual(legacy.t.dialled);
    expect(t.fallbacks).toEqual(['read']);
    expect(t.legacyReads).toBe(legacy.t.legacyReads);
    expect(t.mappingAsks).toBe(legacy.t.mappingAsks);
  });

  it('list_phone_due errors or answers something that is not a row list (the real reader): the same fallback', async () => {
    const legacy = await legacyRun();
    for (const answer of [
      { data: null, error: { message: 'permission denied' } },
      { data: null, error: null },
      { data: { rows: [] }, error: null },
      { data: 'garbage', error: null },
    ]) {
      const reader = createPhoneDueRpcReader(client(() => answer));
      const t = trace();
      const d = {
        ...deps(mixedWorld(), DIALABLE, t),
        listDialableDue: (input: Parameters<PhoneRuntimeReader['listDueEngagements']>[0]) => reader.listDialableDue(input),
      };
      const result = await runPhoneDuePass(d, { now: NOW, limit: 10 });
      const label = JSON.stringify(answer);
      expect(result, label).toEqual(legacy.result);
      expect(t.dialled, label).toEqual(legacy.t.dialled);
      expect(t.fallbacks, label).toEqual(['read']);
    }
  });

  it('a failing widening read falls back too, and the pass still dials what legacy dials', async () => {
    // Ten rows that admission refuses for a starving reason fill the first
    // dialable read without spending the budget, so the pass widens once.
    seq = 0;
    const world = (): Row[] => [
      ...Array.from({ length: 10 }, (_, i) => row(`s${i + 1}`, 'ingestion')),
      row('w1', null), row('w2', null),
    ];
    const tl = trace();
    const l = await runPhoneDuePass(deps(world(), LEGACY, tl), { now: NOW, limit: 10 });
    const t = trace();
    const d = await runPhoneDuePass(deps(world(), DIALABLE, t, { readThrowsOn: [2] }), { now: NOW, limit: 10 });
    expect(t.fallbacks).toEqual(['read']);
    expect(t.dialled).toEqual(tl.dialled);
    expect(d.dialing).toBe(l.dialing);
  });

  it('after a read fallback, a failing legacy read escapes the pass, exactly as it does today', async () => {
    const t = trace();
    await expect(runPhoneDuePass(
      deps(mixedWorld(), DIALABLE, t, { readThrowsOn: [1], legacyReadThrows: true }), { now: NOW, limit: 10 },
    )).rejects.toThrow('phone_runtime_due_read_error');
    expect(t.offered).toEqual([]);
  });

  it('a throwing fallback sink changes nothing', async () => {
    const legacy = await legacyRun();
    const t = trace();
    const d = { ...deps(mixedWorld(), BOTH, t, { gateThrows: true, readThrowsOn: [1] }), onFallback: () => { throw new Error('x'); } };
    const result = await runPhoneDuePass(d, { now: NOW, limit: 10 });
    expect(result).toEqual(legacy.result);
  });
});

describe('sibling block: a person\'s later engagement waits behind an earlier dropped one, as today', () => {
  function pair(order: 'AB' | 'BA', cause: Cause): Row[] {
    seq = 0;
    const a = row('A', cause, { candidateId: 'c-person' });
    const b = row('B', null, { candidateId: 'c-person' });
    const other = row('X', null);
    // `row` stamps updated_at in creation order, so the array order is the age order.
    if (order === 'AB') return [a, b, other];
    const b2 = row('B', null, { candidateId: 'c-person' });
    const a2 = row('A', cause, { candidateId: 'c-person' });
    void a; void b;
    return [b2, a2, other];
  }

  for (const cause of ['terminal_app', 'budget', 'daily', 'stranded'] as const) {
    it(`A (${cause}) before B: B is not dialled in either mode`, async () => {
      for (const modes of [LEGACY, DIALABLE, BOTH]) {
        const t = trace();
        await runPhoneDuePass(deps(pair('AB', cause), modes, t), { now: NOW, limit: 10 });
        expect(t.dialled, `${modes.gate}/${modes.read}`).toEqual(['X']);
      }
    });

    it(`B before A (${cause}): B is dialled in both modes`, async () => {
      for (const modes of [LEGACY, DIALABLE, BOTH]) {
        const t = trace();
        await runPhoneDuePass(deps(pair('BA', cause), modes, t), { now: NOW, limit: 10 });
        expect(t.dialled, `${modes.gate}/${modes.read}`).toEqual(['B', 'X']);
      }
    });
  }

  it('an earlier sibling the legacy pass never claims (a paused mapping, a callback still ahead) does not block', async () => {
    for (const cause of ['paused', 'later'] as const) {
      for (const modes of [LEGACY, DIALABLE]) {
        const t = trace();
        await runPhoneDuePass(deps(pair('AB', cause), modes, t), { now: NOW, limit: 10 });
        expect(t.dialled, `${cause} ${modes.read}`).toEqual(['B', 'X']);
      }
    }
  });
});
