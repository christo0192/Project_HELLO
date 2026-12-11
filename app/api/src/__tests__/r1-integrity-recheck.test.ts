/**
 * M044 S03, ruling R17: a live flag still OPEN when its rule's `speak_after_s` elapses is asked then.
 * Lexy's gate (ask.ts) plans an `integrity_recheck` job for that moment when the flag arrives too early;
 * the job (recheck.ts) asks then, and is a no-op when the flag ended, was decided, or its booking or the
 * switch went off. The re-check of a re-check is bounded.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { askR1Integrity } from '../lib/r1/meet/integrity/ask.js';
import { R1_INTEGRITY_DEFAULT_RULES } from '../lib/r1/meet/integrity/rules.js';
import { r1IntegrityRecheckDefinition, r1IntegrityRecheckVia, r1IntegrityRecheckViaQueue } from '../lib/r1/meet/integrity/recheck.js';
import { R1_MEET_RECHECK_MAX_N, parseIntegrityRecheckJob, type R1MeetJobSpec } from '../lib/r1/meet/jobs.js';
import type { R1MeetFlowDeps } from '../lib/r1/meet/recall-actions.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';

const START = Date.parse('2026-12-14T10:40:00.000Z');
const BOOKING = liveBooking();
const SPEAK_AFTER_S = 30;
const rule = { ...R1_INTEGRITY_DEFAULT_RULES.face_absent, speak_after_s: SPEAK_AFTER_S };

let fake: FakeIntegrity;
let nowMs: number;
let push: ReturnType<typeof vi.fn>;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let queued: Array<{ spec: R1MeetJobSpec; scheduledAt: string | undefined }>;

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(BOOKING.id, BOOKING);
  fake.storedRules = { face_absent: rule };
  nowMs = START + 2_000;
  push = vi.fn(async () => 'ok' as const);
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  queued = [];
});

function deps(env: NodeJS.ProcessEnv = { R1_MEET_INTEGRITY: 'on' }): R1MeetFlowDeps {
  return {
    env,
    now: () => nowMs,
    log,
    enqueue: async (spec: R1MeetJobSpec, options?: { readonly scheduledAt?: string }) => {
      queued.push({ spec, scheduledAt: options?.scheduledAt });
    },
    integrity: { store: fake.store, push: push as never },
  } as unknown as R1MeetFlowDeps;
}

async function openFlag(endedAt: string | null = null) {
  const stored = await fake.store.insertFlag({
    sessionId: BOOKING.sessionId!, roundId: BOOKING.roundId!, bookingId: BOOKING.id, origin: 'live',
    detectionId: crypto.randomUUID(), epoch: null, ruleId: 'face_absent', ruleVersion: 'r1-integrity-v1', engine: 'pb',
    participantRole: 'candidate', participantId: 101, mode: 'on', startedAt: new Date(START).toISOString(), endedAt,
    measured: {}, thresholds: {}, vlmVerdict: null,
  });
  if (!('flag' in stored)) throw new Error('not stored');
  return stored.flag;
}

const askDeps = () => ({ store: fake.store, push: push as never, now: () => nowMs, log: log as never, recheck: r1IntegrityRecheckVia(deps().enqueue)! });
const jobOf = (flagId: string, n = 0) => parseIntegrityRecheckJob({ kind: 'integrity_recheck', flag_id: flagId, n })!;
const meta = { attempts: 1, maxAttempts: 5, deferCount: 0, deferredAt: null, createdAt: '', isRerun: false, finalAttempt: false, lastDeferReason: null, lastError: null };

describe('the gate plans the re-check', () => {
  it('an open flag before speak_after_s: undecided (none, nothing stored), a re-check planned at start + speak_after_s', async () => {
    const flag = await openFlag();
    await expect(askR1Integrity(askDeps(), { flag, created: true, booking: BOOKING, rule })).resolves.toBe('none');
    expect(fake.flags[0]).toMatchObject({ lexy: null, askClaimedAt: null });
    expect(push).not.toHaveBeenCalled();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.spec.payload).toEqual({ kind: 'integrity_recheck', flag_id: flag.id, n: 0 });
    expect(queued[0]!.spec.dedupKey).toBe(`r1-meet:integrity-recheck:${flag.id}:0`);
    expect(queued[0]!.scheduledAt).toBe(new Date(START + SPEAK_AFTER_S * 1000).toISOString());
  });
  it('speak_after_s 0 (the default): asked at once, nothing planned', async () => {
    const flag = await openFlag();
    await expect(askR1Integrity(askDeps(), { flag, created: true, booking: BOOKING, rule: R1_INTEGRITY_DEFAULT_RULES.face_absent })).resolves.toBe('asked');
    expect(queued).toEqual([]);
  });
  it('a failure to plan it is one closed alert; the flag is kept', async () => {
    const flag = await openFlag();
    const failing = { ...askDeps(), recheck: async () => { throw new Error('queue down'); } };
    await expect(askR1Integrity(failing, { flag, created: true, booking: BOOKING, rule })).resolves.toBe('none');
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_recheck_enqueue_failed' });
    expect(fake.flags).toHaveLength(1);
  });
  it('without a planner (as before): undecided, nothing planned', async () => {
    const flag = await openFlag();
    const { recheck: _recheck, ...plain } = askDeps();
    await expect(askR1Integrity(plain, { flag, created: true, booking: BOOKING, rule })).resolves.toBe('none');
    expect(queued).toEqual([]);
  });
  it('the queue planner writes the r1-meet job with its key, attempts and time', async () => {
    const enqueue = vi.fn(async () => ({}));
    await r1IntegrityRecheckViaQueue(() => ({ enqueue }) as never)('7d000000-0000-4000-8000-000000000050', START + 30_000);
    expect(enqueue).toHaveBeenCalledWith('r1-meet', { kind: 'integrity_recheck', flag_id: '7d000000-0000-4000-8000-000000000050', n: 0 }, {
      dedupKey: 'r1-meet:integrity-recheck:7d000000-0000-4000-8000-000000000050:0', maxAttempts: 5, scheduledAt: new Date(START + 30_000).toISOString(),
    });
  });
});

describe('the re-check job', () => {
  it('the flag still open when the time is up: asked then (say), pushed', async () => {
    const flag = await openFlag();
    nowMs = START + SPEAK_AFTER_S * 1000;
    await expect(r1IntegrityRecheckDefinition.run(deps(), jobOf(flag.id), meta)).resolves.toMatchObject({ receipt: 'processed', code: 'recheck_asked' });
    expect(fake.flags[0]).toMatchObject({ lexy: 'asked' });
    expect(push).toHaveBeenCalledWith(BOOKING.sessionId, { r1_meet_int_face_absent: `ask:${flag.flag8}:${START}:say` });
  });
  it('observe: logged only (log_only)', async () => {
    const flag = await openFlag();
    fake.flags[0]!.mode = 'observe';
    nowMs = START + SPEAK_AFTER_S * 1000 + 500;
    await expect(r1IntegrityRecheckDefinition.run(deps({ R1_MEET_INTEGRITY: 'observe' }), jobOf(flag.id), meta)).resolves.toMatchObject({ code: 'recheck_log_only' });
    expect(push).toHaveBeenCalledWith(BOOKING.sessionId, { r1_meet_int_face_absent: `ask:${flag.flag8}:${START}:log` });
  });
  it('the flag ended before: a no-op, nothing pushed', async () => {
    const flag = await openFlag();
    await fake.store.endFlag(flag.id, new Date(START + 10_000).toISOString(), null);
    nowMs = START + SPEAK_AFTER_S * 1000;
    await expect(r1IntegrityRecheckDefinition.run(deps(), jobOf(flag.id), meta)).resolves.toMatchObject({ receipt: 'ignored', code: 'recheck_flag_ended' });
    expect(push).not.toHaveBeenCalled();
    expect(fake.flags[0]!.lexy).toBeNull();
  });
  it('already decided or claimed: a no-op', async () => {
    const flag = await openFlag();
    await fake.store.setLexy(flag.id, 'capped', new Date(nowMs).toISOString());
    await expect(r1IntegrityRecheckDefinition.run(deps(), jobOf(flag.id), meta)).resolves.toMatchObject({ code: 'recheck_decided' });
    expect(push).not.toHaveBeenCalled();
  });
  it('the flag gone (erased), or its booking gone or no longer in its call', async () => {
    await expect(r1IntegrityRecheckDefinition.run(deps(), jobOf('7d000000-0000-4000-8000-0000000000ff'), meta)).resolves.toMatchObject({ code: 'recheck_flag_gone' });
    const flag = await openFlag();
    nowMs = START + SPEAK_AFTER_S * 1000;
    fake.bookings.set(BOOKING.id, liveBooking({ status: 'completed' }));
    await expect(r1IntegrityRecheckDefinition.run(deps(), jobOf(flag.id), meta)).resolves.toMatchObject({ code: 'recheck_none' });
    expect(push).not.toHaveBeenCalled();
    // That decision is final: the flag is not asked later.
    expect(fake.flags[0]!.lexy).toBe('none');
    const second = await openFlag();
    fake.bookings.delete(BOOKING.id);
    await expect(r1IntegrityRecheckDefinition.run(deps(), jobOf(second.id), meta)).resolves.toMatchObject({ code: 'booking_gone' });
  });
  it('the switch off: done having read nothing; staff and a booking not marked: off for it', async () => {
    const flag = await openFlag();
    fake.calls.length = 0;
    await expect(r1IntegrityRecheckDefinition.run(deps({}), jobOf(flag.id), meta)).resolves.toMatchObject({ code: 'integrity_off' });
    expect(fake.calls).toEqual([]);
    await expect(r1IntegrityRecheckDefinition.run(deps({ R1_MEET_INTEGRITY: 'staff' }), jobOf(flag.id), meta)).resolves.toMatchObject({ code: 'integrity_off' });
    expect(push).not.toHaveBeenCalled();
  });
  it('the time raised meanwhile: one more re-check planned (n + 1), bounded', async () => {
    const flag = await openFlag();
    fake.storedRules = { face_absent: { ...rule, speak_after_s: 120 } };
    nowMs = START + SPEAK_AFTER_S * 1000;
    await expect(r1IntegrityRecheckDefinition.run(deps(), jobOf(flag.id, 1), meta)).resolves.toMatchObject({ code: 'recheck_none' });
    expect(queued.map((q) => q.spec.payload)).toEqual([{ kind: 'integrity_recheck', flag_id: flag.id, n: 2 }]);
    expect(queued[0]!.scheduledAt).toBe(new Date(START + 120_000).toISOString());
    queued.length = 0;
    await r1IntegrityRecheckDefinition.run(deps(), jobOf(flag.id, R1_MEET_RECHECK_MAX_N), meta);
    expect(queued).toEqual([]);
  });
  it('the integrity ports missing: a closed job error', async () => {
    const { integrity: _integrity, ...bare } = deps() as unknown as Record<string, unknown>;
    await expect(r1IntegrityRecheckDefinition.run(bare as unknown as R1MeetFlowDeps, jobOf(BOOKING.id), meta)).rejects.toThrow('r1_integrity_unwired');
  });
});
