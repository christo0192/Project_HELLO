/**
 * M063 (challenge M5): the due pass's urgent lane and WhatsApp-booked calls.
 *
 * With `urgentScheduled` (set only when the runtime composed the booked-call half, WHATSAPP_BOOK_ENABLED on)
 * an urgent `scheduled` row is offered once its live appointment has started (`liveAppointmentStart`, the
 * queue path's TS check; kind `scheduled` admission does not check the start) and skipped
 * `appointment_not_due` before. With `urgentScheduled` absent an urgent `scheduled` row is skipped
 * `unknown_state` and the pass is today's byte for byte.
 */

import { describe, expect, it } from 'vitest';
import { runPhoneDuePass, type PhoneDueDeps } from '../lib/phone-runtime/due-loop.js';
import type { DuePhoneEngagement, PhoneRuntimeReader } from '../lib/phone-runtime/read.js';
import type { DialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import type { PhoneScreeningConfig, PhoneStores } from '../lib/phone-screening/index.js';

/** 17:00 IST, inside the calling window. */
const NOW = new Date('2026-12-24T11:30:00.000Z');
const SLOT_STARTED = '2026-12-24T11:30:00.000Z';
const SLOT_LATER = '2026-12-24T11:45:00.000Z';

function numberOn(line: string): DialableNumber {
  return Object.freeze({ digest: `line:${line}`, toString: () => '[redacted]', toJSON: () => '[redacted]' }) as unknown as DialableNumber;
}

function config(): PhoneScreeningConfig {
  return {
    screeningEnabled: true, runtimeEnabled: true, dialMode: 'synthetic', dialAllowlist: [], dialScope: 'allowlist',
    slotSeconds: 1_800, reconnectBackoffSeconds: 120, infraDeferBackoffSeconds: 300, ringTimeoutSeconds: 45, leaseSeconds: 60,
    webhookMaxBytes: 65_536, webhookToleranceSeconds: 300,
  };
}

let seq = 0;
function eng(id: string, state: 'eligible' | 'scheduled' = 'eligible'): DuePhoneEngagement {
  seq += 1;
  return {
    engagementId: id, state, candidateId: `c-${id}`, roleId: 'role-1', sessionId: null, nextEligibleAt: null,
    noAnswerAttempts: 0, updatedAt: new Date(NOW.getTime() - 100_000_000 + seq * 1_000).toISOString(),
  } as DuePhoneEngagement;
}

interface World {
  deps: PhoneDueDeps;
  offered: string[];
  starts: string[];
}

function world(queue: readonly DuePhoneEngagement[], urgent: readonly DuePhoneEngagement[], opts: {
  urgentScheduled?: boolean;
  appointments?: Readonly<Record<string, string | null>>;
} = {}): World {
  const offered: string[] = [];
  const starts: string[] = [];
  const all = [...queue, ...urgent];
  const reader: PhoneRuntimeReader = {
    async listDueEngagements(input) {
      const scoped = input.onlyEngagementId === undefined ? queue : queue.filter((r) => r.engagementId === input.onlyEngagementId);
      return scoped.slice(0, input.limit);
    },
    async listDialableNumbers(input) {
      const out = new Map<string, DialableNumber>();
      for (const id of input.candidateIds) if (all.some((r) => r.candidateId === id)) out.set(id, numberOn(id));
      return out;
    },
    async findSessionForEngagement() { return null; },
    async findReusableSession() { return null; },
    async countLiveEngagements() { throw new Error('unexpected'); },
    async engagementOwningSession() { throw new Error('unexpected'); },
    async readSessionForReuse() { throw new Error('unexpected'); },
    consent: { async latestConsentRecord() { return null; }, async activeConsentTemplate() { return null; } },
  };
  const backlog = { status: 'ok', admission: { controlPresent: true, halted: false, haltReason: null } } as Awaited<ReturnType<PhoneStores['backlog']>>;
  let reads = 0;
  const deps: PhoneDueDeps = {
    config: config(),
    reader,
    stores: { async backlog() { return backlog; } },
    sessions: { async ensureSession(input) { return `session-${input.engagementId}`; } },
    dialer: { async dial(input) { offered.push(input.engagementId); return { status: 'dialing' }; } },
    async liveAppointmentStart(id) { starts.push(id); return opts.appointments?.[id] ?? null; },
    async listCallNowDue(input) {
      reads += 1;
      return reads === 1 ? urgent.slice(0, input.limit) : [];
    },
    ...(opts.urgentScheduled === undefined ? {} : { urgentScheduled: opts.urgentScheduled }),
  };
  return { deps, offered, starts };
}

const run = (w: World, clock: Date = NOW) => runPhoneDuePass(w.deps, { now: NOW, limit: 3, clock: () => clock });

describe('M063 M5: an urgent scheduled row with urgentScheduled', () => {
  it('is offered once its live appointment has started (start <= now), before the queue', async () => {
    const w = world([eng('d1'), eng('d2')], [eng('b1', 'scheduled')], { urgentScheduled: true, appointments: { b1: SLOT_STARTED } });
    const r = await run(w);
    expect(w.offered).toEqual(['b1', 'd1', 'd2']);
    expect(w.starts).toEqual(['b1']);
    expect(r.callNow).toMatchObject({ offered: 1, dialing: 1, skipped: {} });
  });

  it('is skipped appointment_not_due before its start, and when no live appointment exists', async () => {
    for (const start of [SLOT_LATER, null, 'not a time']) {
      const w = world([eng('d1')], [eng('b1', 'scheduled')], { urgentScheduled: true, appointments: { b1: start } });
      const r = await run(w);
      expect(w.offered).toEqual(['d1']);
      expect(r.callNow).toMatchObject({ offered: 0, skipped: { appointment_not_due: 1 } });
    }
  });

  it('the start check uses the fresh dial clock (a slot reached while the pass runs is offered)', async () => {
    const w = world([], [eng('b1', 'scheduled')], { urgentScheduled: true, appointments: { b1: SLOT_LATER } });
    await run(w, new Date(SLOT_LATER));
    expect(w.offered).toEqual(['b1']);
  });

  it('eligible urgent rows are unchanged (no appointment read for them)', async () => {
    const w = world([eng('d1')], [eng('t1'), eng('b1', 'scheduled')], { urgentScheduled: true, appointments: { b1: SLOT_STARTED } });
    await run(w);
    expect(w.offered).toEqual(['t1', 'b1', 'd1']);
    expect(w.starts).toEqual(['b1']);
  });
});

describe("M063 M5: urgentScheduled absent (or false) is today's branch", () => {
  it('an urgent scheduled row is skipped unknown_state, no appointment read, and the pass result is identical', async () => {
    const mk = (flag?: boolean) => world([eng('d1'), eng('d2')], [eng('t1'), eng('b1', 'scheduled')], {
      ...(flag === undefined ? {} : { urgentScheduled: flag }), appointments: { b1: SLOT_STARTED },
    });
    const today = mk();
    const off = mk(false);
    const todayResult = await run(today);
    const offResult = await run(off);
    expect(today.offered).toEqual(['t1', 'd1', 'd2']);
    expect(today.starts).toEqual([]);
    expect(todayResult.callNow).toMatchObject({ offered: 1, skipped: { unknown_state: 1 } });
    expect(off.offered).toEqual(today.offered);
    expect(off.starts).toEqual([]);
    expect(JSON.stringify(offResult)).toBe(JSON.stringify(todayResult));
  });

  it('with urgentScheduled on but no scheduled rows, the pass equals the flag-off pass byte for byte', async () => {
    const a = world([eng('d1'), eng('d2')], [eng('t1')]);
    const b = world([eng('d1'), eng('d2')], [eng('t1')], { urgentScheduled: true });
    const ra = await run(a);
    const rb = await run(b);
    expect(b.offered).toEqual(a.offered);
    expect(JSON.stringify(rb)).toBe(JSON.stringify(ra));
  });

  it('a reconnect row is still unknown_state with the flag on', async () => {
    const recon = { ...eng('r1'), state: 'reconnecting', sessionId: 'session-r1' } as unknown as DuePhoneEngagement;
    const w = world([], [recon], { urgentScheduled: true });
    const r = await run(w);
    expect(w.offered).toEqual([]);
    expect(r.callNow?.skipped).toEqual({ unknown_state: 1 });
  });
});
