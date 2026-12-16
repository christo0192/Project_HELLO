/**
 * Call now (0214): the due pass's urgent read.
 *
 * `listCallNowDue` (the call-now switch on) is read once before the queue and
 * again between two ordinary dials; its rows go first, outside the budget, at
 * most 5 a pass, through the same offer path. Without it the pass is today's.
 * The fake reader honours `limit` as production does (oldest first).
 */

import { describe, it, expect } from 'vitest';
import {
  PHONE_DUE_CALL_NOW_MAX,
  runPhoneDuePass,
  type PhoneDueDeps,
} from '../lib/phone-runtime/due-loop.js';
import type { DuePhoneEngagement, PhoneRuntimeReader, PhoneTestGate } from '../lib/phone-runtime/read.js';
import { createPhoneDueRpcReader } from '../lib/phone-runtime/due-read.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { DialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import type { PhoneScreeningConfig, PhoneStores } from '../lib/phone-screening/index.js';

/** 11:30 IST: inside the calling window. */
const NOW = new Date('2026-09-01T06:00:00.000Z');
/** 01:30 IST: outside it. */
const NIGHT = new Date('2026-09-14T20:00:00.000Z');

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

interface Row {
  readonly e: DuePhoneEngagement;
  readonly line: string;
}

let seq = 0;
function row(id: string, over: { candidate?: string; line?: string } = {}): Row {
  seq += 1;
  const candidateId = over.candidate ?? `c-${id}`;
  return {
    e: {
      engagementId: id,
      state: 'eligible',
      candidateId,
      roleId: 'role-1',
      sessionId: null,
      nextEligibleAt: null,
      noAnswerAttempts: 0,
      updatedAt: new Date(NOW.getTime() - 100_000_000 + seq * 1_000).toISOString(),
    },
    line: over.line ?? candidateId,
  };
}

type UrgentInput = Parameters<PhoneRuntimeReader['listDueEngagements']>[0];

interface World {
  deps: PhoneDueDeps;
  readonly offered: string[];
  readonly urgentReads: UrgentInput[];
  readonly dueReads: number;
  failures: number;
}

/**
 * `urgent(i)` answers the i-th urgent read (0-based); `undefined` = no urgent
 * reader (the switch off). A function that throws is a failed read.
 */
function world(queue: readonly Row[], opts: {
  urgent?: (i: number) => readonly Row[];
  gate?: PhoneTestGate;
  halted?: boolean;
  refuse?: ReadonlySet<string>;
} = {}): World {
  const offered: string[] = [];
  const urgentReads: UrgentInput[] = [];
  let dueReads = 0;
  const all = new Map<string, Row>();
  for (const r of queue) all.set(r.e.candidateId, r);
  const remember = (rows: readonly Row[]): readonly Row[] => {
    for (const r of rows) all.set(r.e.candidateId, r);
    return rows;
  };

  const reader: PhoneRuntimeReader = {
    ...(opts.gate === undefined ? {} : { activeTestGate: async () => opts.gate ?? null }),
    async listDueEngagements(input) {
      dueReads += 1;
      const scoped = input.onlyEngagementId === undefined
        ? queue
        : queue.filter((r) => r.e.engagementId === input.onlyEngagementId);
      return scoped.slice(0, input.limit).map((r) => r.e);
    },
    async listDialableNumbers(input) {
      const out = new Map<string, DialableNumber>();
      for (const id of input.candidateIds) {
        const r = all.get(id);
        if (r !== undefined) out.set(id, numberOn(r.line));
      }
      return out;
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
  const backlog = {
    status: 'ok',
    admission: halted
      ? { controlPresent: true, halted: true, haltReason: 'operator_pause' }
      : { controlPresent: true, halted: false, haltReason: null },
  } as Awaited<ReturnType<PhoneStores['backlog']>>;

  const w: World = {
    offered,
    urgentReads,
    get dueReads() { return dueReads; },
    failures: 0,
    deps: undefined as unknown as PhoneDueDeps,
  };
  const urgent = opts.urgent;
  (w as { deps: PhoneDueDeps }).deps = {
    config: config(),
    reader,
    stores: { async backlog() { return backlog; } },
    sessions: { async ensureSession(input) { return `session-${input.engagementId}`; } },
    dialer: {
      async dial(input) {
        offered.push(input.engagementId);
        if (opts.refuse?.has(input.engagementId)) {
          return { status: 'refused', refusal: 'admission_refused', detail: 'daily_attempt_exists' };
        }
        return { status: 'dialing' };
      },
    },
    async liveAppointmentStart() { return null; },
    ...(urgent === undefined
      ? {}
      : {
        async listCallNowDue(input: UrgentInput) {
          urgentReads.push(input);
          return remember(urgent(urgentReads.length - 1)).slice(0, input.limit).map((r) => r.e);
        },
        onCallNowReadFailed: () => { w.failures += 1; },
      }),
  };
  return w;
}

const queueOf = (n: number, prefix = 'd'): Row[] => Array.from({ length: n }, (_, i) => row(`${prefix}${i + 1}`));

describe('Call now: the switch off is today', () => {
  it('no urgent reader: the same calls in the same order, and no callNow field', async () => {
    const q = queueOf(6);
    const off = world(q);
    const offResult = await runPhoneDuePass(off.deps, { now: NOW, limit: 4, clock: () => NOW });
    expect(off.offered).toEqual(['d1', 'd2', 'd3', 'd4']);
    expect(offResult).not.toHaveProperty('callNow');
    // An urgent reader that never has a row changes no call either.
    const empty = world(q, { urgent: () => [] });
    const emptyResult = await runPhoneDuePass(empty.deps, { now: NOW, limit: 4, clock: () => NOW });
    expect(empty.offered).toEqual(off.offered);
    const { callNow, ...rest } = emptyResult;
    expect(rest).toEqual(offResult);
    expect(callNow).toEqual({ reads: 4, offered: 0, dialing: 0, skipped: {}, readFailed: false });
  });
});

describe('Call now: the urgent row goes first', () => {
  it('before the queue', async () => {
    const u = row('u1');
    const w = world(queueOf(3), { urgent: (i) => (i === 0 ? [u] : []) });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 3, clock: () => NOW });
    expect(w.offered).toEqual(['u1', 'd1', 'd2', 'd3']);
    // Outside the budget: the queue still gets its 3.
    expect(r.offered).toBe(4);
    expect(r.dialing).toBe(4);
    expect(r.callNow).toMatchObject({ offered: 1, dialing: 1, readFailed: false });
  });

  it('between two dials: a row stamped after the first dial waits for one dial only', async () => {
    const u = row('u1');
    const w = world(queueOf(3), { urgent: (i) => (i === 1 ? [u] : []) });
    await runPhoneDuePass(w.deps, { now: NOW, limit: 3, clock: () => NOW });
    expect(w.offered).toEqual(['d1', 'u1', 'd2', 'd3']);
  });

  it('reads with the due input, a fresh clock, no engagement scope and the remaining cap', async () => {
    const later = new Date(NOW.getTime() + 90_000);
    const w = world(queueOf(2), { urgent: (i) => (i === 0 ? [row('u1')] : []) });
    await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => later });
    expect(w.urgentReads[0]).toMatchObject({
      nowIso: later.toISOString(),
      limit: PHONE_DUE_CALL_NOW_MAX,
      reconnectBackoffSeconds: 120,
      onlyEngagementId: undefined,
    });
    expect(w.urgentReads[1]?.limit).toBe(PHONE_DUE_CALL_NOW_MAX - 1);
  });

  it('a refused urgent offer is counted and never refunds the budget', async () => {
    const w = world(queueOf(2), { urgent: (i) => (i === 0 ? [row('u1')] : []), refuse: new Set(['u1']) });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(w.offered).toEqual(['u1', 'd1', 'd2']);
    expect(r.refusals).toEqual({ 'admission_refused:daily_attempt_exists': 1 });
    expect(r.callNow).toMatchObject({ offered: 1, dialing: 0 });
  });
});

describe('Call now: a failed urgent read', () => {
  it('is reported once, never retried in the pass, and the queue dials as today', async () => {
    const q = queueOf(3);
    const w = world(q, { urgent: () => { throw new Error('phone_runtime_call_now_read_error'); } });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 3, clock: () => NOW });
    expect(w.offered).toEqual(['d1', 'd2', 'd3']);
    expect(w.failures).toBe(1);
    expect(w.urgentReads).toHaveLength(1);
    expect(r.callNow).toEqual({ reads: 1, offered: 0, dialing: 0, skipped: {}, readFailed: true });
    expect(r.skipped).toEqual({});
  });

  it('a throwing failure sink changes nothing', async () => {
    const w = world(queueOf(2), { urgent: () => { throw new Error('x'); } });
    w.deps = { ...w.deps, onCallNowReadFailed: () => { throw new Error('sink'); } } as PhoneDueDeps;
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(w.offered).toEqual(['d1', 'd2']);
    expect(r.callNow?.readFailed).toBe(true);
  });
});

describe('Call now: never two offers to one person or one line', () => {
  it('the queue row of an urgently offered person is skipped candidate_already_offered', async () => {
    const q = [row('d1', { candidate: 'person-a' }), row('d2')];
    const u = row('u1', { candidate: 'person-a' });
    const w = world(q, { urgent: (i) => (i === 0 ? [u] : []) });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(w.offered).toEqual(['u1', 'd2']);
    expect(r.skipped).toEqual({ candidate_already_offered: 1 });
  });

  it('a person gathered into the round before the urgent read is still offered once', async () => {
    // d2's person is gathered in the first round, then stamped between d1 and d2.
    const q = [row('d1'), row('d2', { candidate: 'person-b' }), row('d3')];
    const u = row('u1', { candidate: 'person-b' });
    const w = world(q, { urgent: (i) => (i === 1 ? [u] : []) });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 3, clock: () => NOW });
    expect(w.offered).toEqual(['d1', 'u1', 'd3']);
    expect(r.skipped).toEqual({ candidate_already_offered: 1 });
  });

  it('an urgent row of a person the queue already offered is skipped, as is the same row read twice', async () => {
    const q = [row('d1', { candidate: 'person-c' }), row('d2')];
    const u = row('u1', { candidate: 'person-c' });
    const v = row('v1');
    const w = world(q, { urgent: (i) => (i === 0 ? [v] : i === 1 ? [u, v] : []) });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(w.offered).toEqual(['v1', 'd1', 'd2']);
    expect(r.callNow?.skipped).toEqual({ candidate_already_offered: 1, engagement_already_tried: 1 });
    expect(r.skipped).toEqual({});
  });

  it('one line: the queue row on an urgently offered line is skipped line_already_offered', async () => {
    const q = [row('d1', { line: 'shared' }), row('d2')];
    const u = row('u1', { line: 'shared' });
    const w = world(q, { urgent: (i) => (i === 0 ? [u] : []) });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(w.offered).toEqual(['u1', 'd2']);
    expect(r.skipped).toEqual({ line_already_offered: 1 });
  });
});

describe('Call now: at most 5 a pass', () => {
  it('seven urgent rows: five offered, the budget untouched', async () => {
    const urgent = Array.from({ length: 7 }, (_, i) => row(`u${i + 1}`));
    const w = world(queueOf(2), { urgent: () => urgent });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(w.offered).toEqual(['u1', 'u2', 'u3', 'u4', 'u5', 'd1', 'd2']);
    expect(r.callNow).toMatchObject({ offered: 5, dialing: 5 });
    // The cap reached: no more urgent reads.
    expect(w.urgentReads).toHaveLength(1);
  });

  it('a reader that ignores the limit is still capped at five in process', async () => {
    const urgent = Array.from({ length: 7 }, (_, i) => row(`u${i + 1}`));
    const w = world(queueOf(1), { urgent: () => urgent });
    const inner = w.deps.listCallNowDue as NonNullable<PhoneDueDeps['listCallNowDue']>;
    w.deps = {
      ...w.deps,
      listCallNowDue: async (input) => {
        await inner(input);
        return urgent.map((r) => r.e);
      },
    } as PhoneDueDeps;
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 1, clock: () => NOW });
    expect(w.offered).toEqual(['u1', 'u2', 'u3', 'u4', 'u5', 'd1']);
    expect(r.callNow?.offered).toBe(5);
  });
});

describe('Call now: no urgent read while halted, outside the window or under a test gate', () => {
  it('halted', async () => {
    const w = world(queueOf(2), { urgent: () => [row('u1')], halted: true });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(r.status).toBe('halted');
    expect(w.urgentReads).toHaveLength(0);
    expect(w.offered).toEqual([]);
  });

  it('outside the calling window', async () => {
    const w = world(queueOf(2), { urgent: () => [row('u1')] });
    const r = await runPhoneDuePass(w.deps, { now: NIGHT, limit: 2, clock: () => NIGHT });
    expect(r.skipped).toEqual({ outside_ist_window: 2 });
    expect(w.urgentReads).toHaveLength(0);
    expect(w.offered).toEqual([]);
  });

  it('under a test gate', async () => {
    const q = queueOf(2);
    const gate: PhoneTestGate = {
      id: 'gate-1',
      candidateId: 'c-d1',
      engagementId: 'd1',
      expiresAt: new Date(NOW.getTime() + 600_000).toISOString(),
    };
    const w = world(q, { urgent: () => [row('u1')], gate });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(w.urgentReads).toHaveLength(0);
    expect(w.offered).toEqual(['d1']);
    expect(r).not.toHaveProperty('callNow');
  });
});

describe('Call now: the RPC reader', () => {
  type Call = { name: string; args: Record<string, unknown> };
  const fakeClient = (answer: { data: unknown; error: unknown }, calls: Call[]) =>
    ({
      rpc: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return answer;
      },
    }) as unknown as SupabaseClient;
  const input = {
    nowIso: '2026-09-01T06:00:00.000Z',
    limit: 50,
    reconnectBackoffSeconds: 120,
    excludePhoneParsing: true,
  };
  const dbRow = (id: string) => ({
    id, state: 'eligible', candidate_id: `c-${id}`, role_id: null, session_id: null,
    next_eligible_at: null, no_answer_attempts: 0, updated_at: '2026-09-01T00:00:00.000Z',
  });

  it('calls list_phone_call_now_due with the capped limit and returns at most 5 rows', async () => {
    const calls: Call[] = [];
    const reader = createPhoneDueRpcReader(
      fakeClient({ data: Array.from({ length: 7 }, (_, i) => dbRow(`e${i}`)), error: null }, calls),
    );
    const rows = await (reader.listCallNowDue as NonNullable<typeof reader.listCallNowDue>)(input);
    expect(calls).toEqual([{
      name: 'list_phone_call_now_due',
      args: {
        p_now: '2026-09-01T06:00:00.000Z',
        p_limit: 5,
        p_reconnect_backoff_seconds: 120,
        p_exclude_phone_parsing: true,
      },
    }]);
    expect(rows.map((r) => r.engagementId)).toEqual(['e0', 'e1', 'e2', 'e3', 'e4']);
  });

  it('an error or an answer that is not a list throws a fixed code (never values)', async () => {
    for (const answer of [
      { data: null, error: { message: 'secret detail +919800000000' } },
      { data: { not: 'a list' }, error: null },
    ]) {
      const reader = createPhoneDueRpcReader(fakeClient(answer, []));
      await expect((reader.listCallNowDue as NonNullable<typeof reader.listCallNowDue>)(input))
        .rejects.toThrow(/^phone_runtime_call_now_read_error$/);
    }
  });

  it('a bad clock or backoff is refused before any call', async () => {
    const calls: Call[] = [];
    const reader = createPhoneDueRpcReader(fakeClient({ data: [], error: null }, calls));
    const read = reader.listCallNowDue as NonNullable<typeof reader.listCallNowDue>;
    await expect(read({ ...input, nowIso: 'yesterday' })).rejects.toThrow('phone_runtime_bad_now');
    await expect(read({ ...input, reconnectBackoffSeconds: -1 })).rejects.toThrow('phone_runtime_bad_backoff');
    expect(calls).toEqual([]);
  });
});

describe('Call now: an urgent row is tried at most once a pass (review m3, m4)', () => {
  it('a row skipped for no number is not tried again before every ordinary offer', async () => {
    const u = row('u1');
    const w = world(queueOf(3), { urgent: () => [u] });
    const reader = w.deps.reader;
    w.deps = {
      ...w.deps,
      reader: {
        ...reader,
        async listDialableNumbers(input) {
          const out = new Map(await reader.listDialableNumbers(input));
          out.delete(u.e.candidateId);
          return out;
        },
      },
    };
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 3, clock: () => NOW });
    expect(w.offered).toEqual(['d1', 'd2', 'd3']);
    expect(r.callNow?.skipped.no_dialable_number).toBe(1);
    expect(r.callNow?.skipped.engagement_already_tried).toBe(w.urgentReads.length - 1);
  });

  it('a row with no session asks for a session once a pass', async () => {
    const u = row('u1');
    const w = world(queueOf(3), { urgent: () => [u] });
    let asked = 0;
    const sessions = w.deps.sessions;
    w.deps = {
      ...w.deps,
      sessions: {
        async ensureSession(input) {
          if (input.engagementId === 'u1') { asked += 1; return null; }
          return sessions.ensureSession(input);
        },
      },
    };
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 3, clock: () => NOW });
    expect(asked).toBe(1);
    expect(w.offered).toEqual(['d1', 'd2', 'd3']);
    expect(r.callNow?.skipped.no_session).toBe(1);
  });

  it('a lane-wide refusal of an urgent dial ends urgent offers for the pass; the queue goes on', async () => {
    const w = world(queueOf(2), { urgent: () => [row('u1'), row('u2')] });
    const dialer = w.deps.dialer;
    w.deps = {
      ...w.deps,
      dialer: {
        async dial(input) {
          if (input.engagementId === 'u1') {
            await dialer.dial(input);
            return { status: 'refused', refusal: 'admission_refused', detail: 'fleet_daily_cap_reached' };
          }
          return dialer.dial(input);
        },
      },
    };
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 2, clock: () => NOW });
    expect(w.offered).toEqual(['u1', 'd1', 'd2']);
    expect(w.urgentReads).toHaveLength(1);
    expect(r.callNow).toMatchObject({ offered: 1, dialing: 0 });
  });

  it('a row refusal of an urgent dial does not end urgent offers', async () => {
    const w = world(queueOf(1), { urgent: (i) => (i === 0 ? [row('u1'), row('u2')] : []), refuse: new Set(['u1']) });
    const r = await runPhoneDuePass(w.deps, { now: NOW, limit: 1, clock: () => NOW });
    expect(w.offered).toEqual(['u1', 'u2', 'd1']);
    expect(r.callNow).toMatchObject({ offered: 2, dialing: 1 });
  });
});
