/**
 * 2026-12-10 — undialable rows must not block the phone due queue.
 *
 * Production read `phone_due_diag gate.0:ex10:of2:di0` pass after pass with
 * about 430 calls waiting: the ten oldest due rows were two paused-mapping
 * refusals, six callbacks booked for later and two reconnects whose session
 * had already ended, and the pass only ever worked on the ten rows it read.
 *
 * Unlike the older due-pass suites, the fake reader here HONOURS `limit` the
 * way the production reader does (oldest first, at most `limit` rows), because
 * the defect lived exactly in the gap between "rows read" and "calls offered".
 */

import { describe, it, expect } from 'vitest';
import {
  PHONE_DUE_MAPPING_NOT_ENABLED,
  PHONE_DUE_READ_WINDOW_MAX,
  PHONE_DUE_ROW_REFUSALS,
  PHONE_DUE_CODE_CLASS,
  createPhoneDueStarvationTracker,
  phoneDueDiagSummary,
  phoneDueReadWindow,
  phoneDueStarvingCodes,
  runPhoneDuePass,
  type PhoneDueDeps,
  type PhoneDueResult,
} from '../lib/phone-runtime/due-loop.js';
import {
  createPhoneRuntimeReader,
  type DuePhoneEngagement,
  type PhoneRuntimeReader,
  type PhoneTestGate,
} from '../lib/phone-runtime/read.js';
import type { DialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import type { PhoneScreeningConfig, PhoneStores } from '../lib/phone-screening/index.js';

// ── Fixtures ─────────────────────────────────────────────────────────────

/** 11:30 IST: inside the calling window. */
const NOW = new Date('2026-09-01T06:00:00.000Z');
/** 01:30 IST: outside it. */
const NIGHT = new Date('2026-09-14T20:00:00.000Z');

function iso(offsetSeconds: number, from: Date = NOW): string {
  return new Date(from.getTime() + offsetSeconds * 1_000).toISOString();
}

/** One stand-in number per LINE; never a dialable literal. */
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

type Kind = 'dialable' | 'paused' | 'later' | 'stranded' | 'consent' | 'suppressed' | 'nonumber';

interface Row {
  readonly e: DuePhoneEngagement;
  readonly kind: Kind;
  readonly line: string;
}

let seq = 0;
/** A due row of a given kind; `age` orders the queue (larger = older). */
function row(kind: Kind, id: string, over: Partial<DuePhoneEngagement> = {}, line?: string): Row {
  seq += 1;
  const base: DuePhoneEngagement = {
    engagementId: id,
    state: kind === 'later' ? 'scheduled' : kind === 'stranded' ? 'reconnecting' : 'eligible',
    candidateId: `c-${id}`,
    roleId: 'role-1',
    sessionId: kind === 'stranded' ? `s-${id}` : null,
    nextEligibleAt: null,
    noAnswerAttempts: 0,
    updatedAt: iso(-100_000 + seq),
  };
  return { e: { ...base, ...over }, kind, line: line ?? `c-${id}` };
}

function many(kind: Kind, prefix: string, n: number): Row[] {
  return Array.from({ length: n }, (_, i) => row(kind, `${prefix}${i + 1}`));
}

/** The production head of 2026-12-10, then dialable rows. */
function productionHead(dialable: number): Row[] {
  return [
    ...many('paused', 'p', 2),
    ...many('later', 'a', 6),
    ...many('stranded', 'r', 2),
    ...many('dialable', 'd', dialable),
  ];
}

interface World {
  readonly deps: PhoneDueDeps;
  readonly reads: Array<Parameters<PhoneRuntimeReader['listDueEngagements']>[0]>;
  readonly numberReads: string[][];
  readonly mappingAsks: string[][];
  readonly sessions: string[];
  readonly offered: string[];
  readonly appointments: string[];
}

function world(rows: readonly Row[], opts: {
  predictMappings?: boolean;
  mappingThrows?: boolean;
  gate?: PhoneTestGate;
  hold?: () => boolean;
  lane?: 'at_capacity';
} = {}): World {
  const reads: World['reads'] = [];
  const numberReads: string[][] = [];
  const mappingAsks: string[][] = [];
  const sessions: string[] = [];
  const offered: string[] = [];
  const appointments: string[] = [];
  const byEngagement = new Map(rows.map((r) => [r.e.engagementId, r]));
  const byCandidate = new Map(rows.map((r) => [r.e.candidateId, r]));

  const reader: PhoneRuntimeReader = {
    ...(opts.gate === undefined ? {} : { activeTestGate: async () => opts.gate ?? null }),
    async listDueEngagements(input) {
      reads.push(input);
      const scoped = input.onlyEngagementId === undefined
        ? rows
        : rows.filter((r) => r.e.engagementId === input.onlyEngagementId);
      // Like production: bounded by `limit`, oldest first, never more.
      return scoped.slice(0, input.limit).map((r) => r.e);
    },
    async listDialableNumbers(input) {
      numberReads.push([...input.candidateIds]);
      const out = new Map<string, DialableNumber>();
      for (const id of input.candidateIds) {
        const r = byCandidate.get(id);
        if (r !== undefined && r.kind !== 'nonumber') out.set(id, numberOn(r.line));
      }
      return out;
    },
    ...(opts.predictMappings === true
      ? {
        async listMappingNotEnabled(input: { engagementIds: readonly string[] }) {
          mappingAsks.push([...input.engagementIds]);
          if (opts.mappingThrows === true) throw new Error('phone_runtime_mapping_read_error');
          return new Set(input.engagementIds.filter((id) => byEngagement.get(id)?.kind === 'paused'));
        },
      }
      : {}),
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

  const halted = opts.gate !== undefined;
  const backlog = {
    status: 'ok',
    admission: halted
      ? { controlPresent: true, halted: true, haltReason: 'operator_pause' }
      : { controlPresent: true, halted: false, haltReason: null },
  } as Awaited<ReturnType<PhoneStores['backlog']>>;

  const deps: PhoneDueDeps = {
    config: config(),
    reader,
    stores: { async backlog() { return backlog; } },
    sessions: {
      async ensureSession(input) {
        sessions.push(input.engagementId);
        // A reconnect whose bound session already ended: `existing_terminal`.
        return byEngagement.get(input.engagementId)?.kind === 'stranded'
          ? null
          : `session-${input.engagementId}`;
      },
    },
    dialer: {
      async dial(input) {
        offered.push(input.engagementId);
        const kind = byEngagement.get(input.engagementId)?.kind;
        if (opts.lane === 'at_capacity') {
          return { status: 'refused', refusal: 'admission_refused', detail: 'at_capacity' };
        }
        if (kind === 'paused') {
          return { status: 'refused', refusal: 'admission_refused', detail: 'mapping_not_enabled' };
        }
        if (kind === 'consent') {
          return { status: 'refused', refusal: 'admission_refused', detail: 'consent_missing' };
        }
        if (kind === 'suppressed') {
          return { status: 'refused', refusal: 'admission_refused', detail: 'suppressed' };
        }
        return { status: 'dialing' };
      },
    },
    async liveAppointmentStart(engagementId) {
      appointments.push(engagementId);
      // A callback booked for later the same day.
      return byEngagement.get(engagementId)?.kind === 'later' ? iso(3_600) : iso(-60);
    },
    ...(opts.hold === undefined ? {} : { holdPhoneParsing: opts.hold }),
  };

  return { deps, reads, numberReads, mappingAsks, sessions, offered, appointments };
}

const dialledOnly = (w: World, rows: readonly Row[]): string[] =>
  w.offered.filter((id) => rows.find((r) => r.e.engagementId === id)?.kind === 'dialable');

// ── R1: the regression ───────────────────────────────────────────────────

describe('regression 2026-12-10: the production head no longer blocks the pass', () => {
  it('2 paused-mapping refusals, 6 later callbacks, 2 stranded reconnects, then dialable rows: limit 10 dials 10', async () => {
    // Before the fix this pass read ten rows, offered the two paused ones,
    // skipped the other eight and dialled NOBODY (ex10:of2:di0). It fails on
    // origin/main's due-loop.ts with `dialing` 0.
    const rows = productionHead(30);
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });

    expect(result.status).toBe('ok');
    expect(result.dialing).toBe(10);
    expect(dialledOnly(w, rows)).toEqual(Array.from({ length: 10 }, (_, i) => `d${i + 1}`));
    // The skips are still counted, with the same vocabulary.
    expect(result.skipped).toMatchObject({ appointment_not_due: 6, no_session: 2 });
    expect(result.refusals).toEqual({ 'admission_refused:mapping_not_enabled': 2 });
    // Two reads: the usual one, then ONE widening.
    expect(w.reads.map((r) => r.limit)).toEqual([10, phoneDueReadWindow(10)]);
    // `ex` reports the rows actually examined, in the unchanged format.
    expect(phoneDueDiagSummary(false, result.examined, result.offered, result.dialing))
      .toBe(`gate.0:ex${result.examined}:of12:di10`);
    expect(result.examined).toBeGreaterThan(10);
    expect(result.examined).toBeLessThanOrEqual(10 + phoneDueReadWindow(10));
  });

  it('with the mapping prediction wired, the paused rows cost no session and no admission', async () => {
    const rows = productionHead(30);
    const w = world(rows, { predictMappings: true });
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });

    expect(result.dialing).toBe(10);
    expect(w.offered).not.toContain('p1');
    expect(w.offered).not.toContain('p2');
    expect(w.sessions).not.toContain('p1');
    expect(w.sessions).not.toContain('p2');
    // Counted under the refusal admission gives them: one code for one fact.
    expect(result.refusals).toEqual({ [PHONE_DUE_MAPPING_NOT_ENABLED]: 2 });
    expect(result.offered).toBe(10);
  });
});

// ── R1 / R7: the limit bounds offers ─────────────────────────────────────

describe('the limit bounds calls offered per pass', () => {
  it('100 dialable rows and limit 3: exactly 3 offered, one read, no widening', async () => {
    const rows = many('dialable', 'x', 100);
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 3 });
    expect(result.offered).toBe(3);
    expect(result.dialing).toBe(3);
    expect(w.offered).toEqual(['x1', 'x2', 'x3']);
    expect(w.reads.map((r) => r.limit)).toEqual([3]);
    expect(w.numberReads).toEqual([['c-x1', 'c-x2', 'c-x3']]);
    expect(result.examined).toBe(3);
  });

  it('a healthy full first read behaves exactly as before: one read, one number read', async () => {
    const rows = many('dialable', 'h', 10);
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(result).toMatchObject({ examined: 10, offered: 10, dialing: 10, skipped: {}, refusals: {} });
    expect(w.reads).toHaveLength(1);
    expect(w.numberReads).toHaveLength(1);
  });

  it('a first read that is not full is the whole due set: no widening', async () => {
    const rows = [...many('later', 'l', 3), ...many('dialable', 'k', 2)];
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(result.dialing).toBe(2);
    expect(w.reads).toHaveLength(1);
  });

  it('a row-scoped refusal gives its charge back; a lane-wide one keeps it', async () => {
    // Three row refusals (the refund cap at limit 3) still leave all three calls.
    const rowScoped = [...many('consent', 'n', 3), ...many('dialable', 'y', 10)];
    const w1 = world(rowScoped);
    const r1 = await runPhoneDuePass(w1.deps, { now: NOW, limit: 3 });
    expect(r1.dialing).toBe(3);
    expect(r1.offered).toBe(6);
    expect(r1.refusals).toEqual({ 'admission_refused:consent_missing': 3 });

    // At capacity: the same three offers as before the fix, never the window.
    const w2 = world(many('dialable', 'z', 50), { lane: 'at_capacity' });
    const r2 = await runPhoneDuePass(w2.deps, { now: NOW, limit: 3 });
    expect(r2.offered).toBe(3);
    expect(r2.refusals).toEqual({ 'admission_refused:at_capacity': 3 });
    expect(w2.reads).toHaveLength(1);
  });

  it('every row-scoped refusal is a classified count key', () => {
    for (const key of PHONE_DUE_ROW_REFUSALS) {
      expect(Object.prototype.hasOwnProperty.call(PHONE_DUE_CODE_CLASS, key), key).toBe(true);
    }
    for (const lane of [
      'admission_refused:at_capacity',
      'admission_refused:fleet_daily_cap_reached',
      'admission_refused:window_closed',
      'admission_refused:halted',
      'admission_refused:halt_unreadable',
      'admission_deferred:window_closed_defer',
      'admission_deferred:dial_not_allowlisted',
      'worker_not_ready',
      'originate_failed',
      'unknown',
    ]) {
      expect(PHONE_DUE_ROW_REFUSALS.has(lane), lane).toBe(false);
    }
  });
});

// ── R2: bounded read and bounded work ────────────────────────────────────

describe('the read and the work stay bounded', () => {
  it('the window is four times the limit, never above 100', () => {
    expect(phoneDueReadWindow(1)).toBe(4);
    expect(phoneDueReadWindow(3)).toBe(12);
    expect(phoneDueReadWindow(10)).toBe(40);
    expect(phoneDueReadWindow(25)).toBe(100);
    expect(phoneDueReadWindow(500)).toBe(PHONE_DUE_READ_WINDOW_MAX);
    expect(phoneDueReadWindow(Number.NaN)).toBe(4);
    expect(phoneDueReadWindow(0)).toBe(4);
  });

  it('a pass of nothing but undialable rows asks the reader at most twice, for at most the window', async () => {
    const rows = many('stranded', 's', 300);
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 25 });
    expect(w.reads.map((r) => r.limit)).toEqual([25, 100]);
    expect(Math.max(...w.reads.map((r) => r.limit))).toBeLessThanOrEqual(PHONE_DUE_READ_WINDOW_MAX);
    expect(result.examined).toBe(100);
    expect(w.sessions.length).toBeLessThanOrEqual(100);
    // Number reads are batched per round of one budget: ceil(100 / 25).
    expect(w.numberReads.length).toBeLessThanOrEqual(4);
    expect(result.dialing).toBe(0);
  });

  it('a later callback is never asked for its number, never gets a session, never reaches admission', async () => {
    const rows = productionHead(5);
    const w = world(rows);
    await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    const later = rows.filter((r) => r.kind === 'later');
    for (const r of later) {
      expect(w.numberReads.flat()).not.toContain(r.e.candidateId);
      expect(w.sessions).not.toContain(r.e.engagementId);
      expect(w.offered).not.toContain(r.e.engagementId);
    }
  });
});

// ── R3 / R6: order, dedup, test gate, hold, window ───────────────────────

describe('nothing else changes', () => {
  it('dialable rows are offered in the reader order, oldest first, across the widening', async () => {
    const rows = [
      row('dialable', 'o1'), ...many('later', 'q', 4), row('dialable', 'o2'),
      ...many('stranded', 't', 5), row('dialable', 'o3'), row('dialable', 'o4'),
    ];
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 4 });
    expect(result.dialing).toBe(4);
    expect(w.offered).toEqual(['o1', 'o2', 'o3', 'o4']);
  });

  it('one offer per candidate and per line, also across the widening', async () => {
    const rows = [
      ...many('stranded', 'u', 3),
      row('dialable', 'v1', { candidateId: 'same' }),
      row('dialable', 'v2', { candidateId: 'same' }),
      row('dialable', 'w1', {}, 'shared-line'),
      row('dialable', 'w2', {}, 'shared-line'),
      row('dialable', 'w3'),
    ];
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 3 });
    expect(w.offered).toEqual(['v1', 'w1', 'w3']);
    expect(result.skipped).toMatchObject({ candidate_already_offered: 1, line_already_offered: 1 });
  });

  it('a no_session row does not claim its line: a sibling on the same line is still dialled', async () => {
    const rows = [
      row('stranded', 'ns', {}, 'one-line'),
      row('dialable', 'ok', {}, 'one-line'),
    ];
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(w.offered).toEqual(['ok']);
    expect(result.skipped).toEqual({ no_session: 1 });
  });

  it('the test gate reads its one row once, never widens and never asks about mappings', async () => {
    const rows = [row('stranded', 'gated'), ...many('dialable', 'g', 20)];
    const gate: PhoneTestGate = {
      id: 'gate-1', candidateId: 'c-gated', engagementId: 'gated', expiresAt: iso(600),
    };
    const w = world(rows, { gate, predictMappings: true });
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 1 });
    expect(w.reads).toHaveLength(1);
    expect(w.reads[0]).toMatchObject({ limit: 1, onlyEngagementId: 'gated' });
    expect(w.mappingAsks).toEqual([]);
    expect(result).toMatchObject({ examined: 1, offered: 0, dialing: 0, skipped: { no_session: 1 } });
  });

  it('the phone-parsing hold is consulted once and reaches BOTH reads', async () => {
    let consulted = 0;
    const rows = productionHead(20);
    const w = world(rows, { hold: () => { consulted += 1; return true; } });
    await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(consulted).toBe(1);
    expect(w.reads.map((r) => r.excludePhoneParsing)).toEqual([true, true]);
  });

  it('a closed IST window reads the due rows once and nothing expensive', async () => {
    const rows = productionHead(20);
    const w = world(rows, { predictMappings: true });
    const result = await runPhoneDuePass(w.deps, { now: NIGHT, limit: 10 });
    expect(result).toMatchObject({
      status: 'ok', examined: 10, offered: 0, dialing: 0, skipped: { outside_ist_window: 10 },
    });
    expect(w.reads).toHaveLength(1);
    expect(w.numberReads).toEqual([]);
    expect(w.sessions).toEqual([]);
    expect(w.appointments).toEqual([]);
    expect(w.mappingAsks).toEqual([]);
  });
});

// ── R4: the mapping prediction is advisory ───────────────────────────────

describe('the paused-mapping prediction', () => {
  it('a failed prediction changes nothing: the rows are offered and refused as before', async () => {
    const rows = productionHead(30);
    const w = world(rows, { predictMappings: true, mappingThrows: true });
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(w.offered).toContain('p1');
    expect(w.offered).toContain('p2');
    expect(result.dialing).toBe(10);
  });

  it('asks only about clock-due rows, and a predicted row claims nothing', async () => {
    const rows = [
      row('paused', 'pp', { candidateId: 'person' }),
      row('dialable', 'sib', { candidateId: 'person' }),
      row('dialable', 'future', { nextEligibleAt: iso(3_600) }),
    ];
    const w = world(rows, { predictMappings: true });
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(w.mappingAsks).toEqual([['pp', 'sib']]);
    // The sibling engagement of the same person is dialled: the predicted row
    // never claimed the candidate's one offer.
    expect(w.offered).toEqual(['sib']);
    expect(result.refusals).toEqual({ [PHONE_DUE_MAPPING_NOT_ENABLED]: 1 });
    expect(result.skipped).toEqual({ not_yet_due: 1 });
  });
});

// ── R6: the starvation detector ──────────────────────────────────────────

describe('starvation detection', () => {
  const ALERT_SEC = 300;

  async function observeFor(result: PhoneDueResult): Promise<boolean> {
    const tracker = createPhoneDueStarvationTracker(ALERT_SEC);
    tracker.observe(result, 0);
    return tracker.observe(result, (ALERT_SEC + 1) * 1000).alarmRaised;
  }

  it('still alarms for a pass in which every row is no_session and nothing is dialled', async () => {
    const w = world(many('stranded', 'st', 30));
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(result.dialing).toBe(0);
    expect(phoneDueStarvingCodes(result)).toEqual(['no_session']);
    expect(await observeFor(result)).toBe(true);
  });

  it('does not alarm when undialable rows are examined but a call is placed', async () => {
    const w = world(productionHead(1));
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(result.skipped).toMatchObject({ no_session: 2 });
    expect(result.dialing).toBe(1);
    expect(phoneDueStarvingCodes(result)).toEqual([]);
    expect(await observeFor(result)).toBe(false);
  });
});

// ── The production reader's mapping read ─────────────────────────────────

describe('createPhoneRuntimeReader().listMappingNotEnabled', () => {
  interface Call { table: string; columns: string; ins: Array<[string, unknown[]]>; limit: number | null }

  function fakeClient(tables: Record<string, Array<Record<string, unknown>>>, failOn?: string) {
    const calls: Call[] = [];
    const client = {
      from(table: string) {
        const call: Call = { table, columns: '', ins: [], limit: null };
        calls.push(call);
        const builder = {
          select(columns: string) { call.columns = columns; return builder; },
          in(column: string, values: unknown[]) { call.ins.push([column, [...values]]); return builder; },
          limit(n: number) { call.limit = n; return builder; },
          then(resolve: (v: { data: unknown; error: unknown }) => unknown) {
            if (failOn === table) return Promise.resolve(resolve({ data: null, error: { message: 'x' } }));
            const rows = (tables[table] ?? []).filter((r) =>
              call.ins.every(([col, vals]) => vals.includes(r[col])));
            return Promise.resolve(resolve({ data: rows, error: null }));
          },
        };
        return builder;
      },
    };
    return { client: client as never, calls };
  }

  const TABLES = {
    ashby_job_mappings: [
      { id: 'm-on', status: 'enabled' },
      { id: 'm-paused', status: 'paused' },
      { id: 'm-drift', status: 'drift' },
    ],
    phone_engagements: [
      { id: 'e-on', application_link_id: 'l-on' },
      { id: 'e-paused', application_link_id: 'l-paused' },
      { id: 'e-drift', application_link_id: 'l-drift' },
      { id: 'e-nomap', application_link_id: 'l-nomap' },
    ],
    ashby_application_links: [
      { id: 'l-on', job_mapping_id: 'm-on' },
      { id: 'l-paused', job_mapping_id: 'm-paused' },
      { id: 'l-drift', job_mapping_id: 'm-drift' },
      { id: 'l-nomap', job_mapping_id: null },
    ],
  };

  it('answers exactly the engagements whose mapping is paused or drifted', async () => {
    const { client, calls } = fakeClient(TABLES);
    const found = await createPhoneRuntimeReader(client).listMappingNotEnabled!({
      engagementIds: ['e-on', 'e-paused', 'e-drift', 'e-nomap'],
    });
    expect([...found].sort()).toEqual(['e-drift', 'e-paused']);
    expect(calls.map((c) => c.table)).toEqual([
      'ashby_job_mappings', 'phone_engagements', 'ashby_application_links',
    ]);
    // Explicit, star-free columns; every read bounded.
    expect(calls.map((c) => c.columns)).toEqual(['id', 'id,application_link_id', 'id,job_mapping_id']);
    for (const c of calls) expect(c.limit).not.toBeNull();
    expect(calls[0]!.ins).toEqual([['status', ['paused', 'drift']]]);
  });

  it('one small read when no mapping is paused, and none at all for no ids', async () => {
    const enabledOnly = { ...TABLES, ashby_job_mappings: [{ id: 'm-on', status: 'enabled' }] };
    const a = fakeClient(enabledOnly);
    expect((await createPhoneRuntimeReader(a.client).listMappingNotEnabled!({
      engagementIds: ['e-on', 'e-paused'],
    })).size).toBe(0);
    expect(a.calls).toHaveLength(1);

    const b = fakeClient(TABLES);
    expect((await createPhoneRuntimeReader(b.client).listMappingNotEnabled!({
      engagementIds: [],
    })).size).toBe(0);
    expect(b.calls).toHaveLength(0);
  });

  it('a read error throws a bare stable code (the due pass treats it as no prediction)', async () => {
    for (const table of ['ashby_job_mappings', 'phone_engagements', 'ashby_application_links']) {
      const { client } = fakeClient(TABLES, table);
      await expect(createPhoneRuntimeReader(client).listMappingNotEnabled!({
        engagementIds: ['e-paused'],
      })).rejects.toThrow(/^phone_runtime_mapping_read_error$/);
    }
  });
});

// ── Review round 1: bounded refunds (B1) and gathering only what can be offered (B2) ──

describe('review round 1', () => {
  it('B1: refunds are capped at the budget: limit 3, 50 rows refused consent_missing -> exactly 6 offers', async () => {
    const w = world(many('consent', 'cm', 50));
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 3 });
    expect(result.offered).toBe(6);
    expect(w.offered).toHaveLength(6);
    expect(w.sessions).toHaveLength(6);
    expect(result.dialing).toBe(0);
    expect(result.refusals).toEqual({ 'admission_refused:consent_missing': 6 });
  });

  it('B1: production head plus 5 suppressed refusals, then dialable rows: limit 10 still places 10 calls', async () => {
    const rows = [
      ...many('paused', 'p', 2),
      ...many('later', 'a', 6),
      ...many('stranded', 'r', 2),
      ...many('suppressed', 'sp', 5),
      ...many('dialable', 'd', 30),
    ];
    const w = world(rows, { predictMappings: true });
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 10 });
    expect(result.dialing).toBe(10);
    expect(dialledOnly(w, rows)).toEqual(Array.from({ length: 10 }, (_, i) => `d${i + 1}`));
    expect(result.refusals).toEqual({
      [PHONE_DUE_MAPPING_NOT_ENABLED]: 2,
      'admission_refused:suppressed': 5,
    });
    expect(result.offered).toBe(15);
  });

  it('B2: a later round reads numbers only for as many rows as it can still offer', async () => {
    // Round 1 (3 rows): a consent refusal (refunded), a dial, a no_session.
    // One offer is spent, so round 2 may gather at most 2 rows.
    const rows = [
      row('consent', 'b-n'),
      row('dialable', 'b-d'),
      row('stranded', 'b-r'),
      ...many('dialable', 'b-x', 20),
    ];
    const w = world(rows);
    const result = await runPhoneDuePass(w.deps, { now: NOW, limit: 3 });
    expect(w.numberReads[0]).toEqual(['c-b-n', 'c-b-d', 'c-b-r']);
    expect(w.numberReads[1]).toEqual(['c-b-x1', 'c-b-x2']);
    for (const read of w.numberReads.slice(1)) expect(read.length).toBeLessThanOrEqual(2);
    expect(result.dialing).toBe(3);
    expect(w.offered).toEqual(['b-n', 'b-d', 'b-x1', 'b-x2']);
    // No candidate was claimed for a row the pass then dropped.
    expect(result.skipped).toEqual({ no_session: 1 });
  });
});
