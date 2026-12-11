/**
 * M044 S02: `participant_joined`, made by the API from the durable join rows
 * (integrity/participant.ts, called by the `recall_event` handler). Off reads nothing; on stores
 * the flag when someone joins while an established candidate is present, records the host, asks
 * Lexy only for a non-host, and ends the flag (with a clear) when they leave. It never throws.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runR1IntegrityParticipantEvent, r1IntegrityDerivedId, type R1IntegrityParticipantInput } from '../lib/r1/meet/integrity/participant.js';
import { R1_INTEGRITY_DEFAULT_RULES } from '../lib/r1/meet/integrity/rules.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';

const NOW = Date.parse('2026-12-14T10:45:00.000Z');
const BOOKING = liveBooking();
const BOT_PARTICIPANT = 100;
const CANDIDATE = 101;

let fake: FakeIntegrity;
let push: ReturnType<typeof vi.fn>;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let call: ReturnType<typeof vi.fn>;

const speakingJoin = { ...R1_INTEGRITY_DEFAULT_RULES.participant_joined, action: 'record_and_speak' as const };

function input(overrides: Partial<R1IntegrityParticipantInput> & { env?: NodeJS.ProcessEnv } = {}): R1IntegrityParticipantInput {
  return {
    env: { R1_MEET_INTEGRITY: 'on' },
    log: log as never,
    now: () => NOW,
    integrity: { store: fake.store, push: push as never },
    booking: BOOKING,
    event: { type: 'join', participantId: 205, isHost: false, occurredAt: '2026-12-14T10:44:58.000Z' },
    call: call as unknown as R1IntegrityParticipantInput['call'],
    ...overrides,
  };
}

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.storedRules = { participant_joined: speakingJoin };
  fake.candidates.push({
    bookingId: BOOKING.id, recallBotId: BOOKING.recallBotId!, sessionId: BOOKING.sessionId, epoch: 1,
    row: { participantId: CANDIDATE, role: 'candidate', decidedBy: 'rule', at: '2026-12-14T10:31:00.000Z' },
  });
  push = vi.fn(async () => 'ok' as const);
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  call = vi.fn(async () => ({
    events: [
      { type: 'join', participantId: 205 },
      { type: 'join', participantId: CANDIDATE },
      { type: 'join', participantId: BOT_PARTICIPANT },
    ],
    botParticipantId: BOT_PARTICIPANT,
  }));
});

describe('integrity off for the booking', () => {
  for (const env of [{}, { R1_MEET_INTEGRITY: 'off' }, { R1_MEET_INTEGRITY: 'staff' }, { R1_MEET_INTEGRITY: 'bogus' }]) {
    it(`reads and writes nothing (${JSON.stringify(env)})`, async () => {
      await runR1IntegrityParticipantEvent(input({ env, integrity: undefined }));
      await runR1IntegrityParticipantEvent(input({ env }));
      expect(fake.calls).toEqual([]);
      expect(call).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
      if (env.R1_MEET_INTEGRITY === 'bogus') expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_meet_integrity_switch_invalid' });
      else expect(log.error).not.toHaveBeenCalled();
    });
  }
});

describe('a join while the established candidate is present', () => {
  it('stores participant_joined (other), asks Lexy, idempotent on a re-run', async () => {
    await runR1IntegrityParticipantEvent(input());
    expect(fake.flags).toHaveLength(1);
    expect(fake.flags[0]).toMatchObject({
      ruleId: 'participant_joined', engine: 'events', origin: 'live', epoch: null, participantRole: 'other',
      participantId: 205, mode: 'on', startedAt: '2026-12-14T10:44:58.000Z', measured: { is_host: false }, lexy: 'asked',
      detectionId: r1IntegrityDerivedId(`r1-integrity:participant_joined:${BOOKING.recallBotId}:205:2026-12-14T10:44:58.000Z`),
    });
    expect(push).toHaveBeenCalledWith(BOOKING.sessionId, {
      r1_meet_int_participant_joined: `ask:${fake.flags[0]!.flag8}:${Date.parse('2026-12-14T10:44:58.000Z')}:say`,
    });
    await runR1IntegrityParticipantEvent(input());
    expect(fake.flags).toHaveLength(1);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('the host is recorded (role host, is_host) and never asked', async () => {
    await runR1IntegrityParticipantEvent(input({ event: { type: 'join', participantId: 205, isHost: true, occurredAt: null } }));
    expect(fake.flags[0]).toMatchObject({ participantRole: 'host', measured: { is_host: true }, lexy: 'none', startedAt: new Date(NOW).toISOString() });
    expect(push).not.toHaveBeenCalled();
  });

  it('the default rule (record) stores without asking; observe logs', async () => {
    fake.storedRules = null;
    await runR1IntegrityParticipantEvent(input());
    expect(fake.flags[0]!.lexy).toBe('none');
    fake.storedRules = { participant_joined: speakingJoin };
    await runR1IntegrityParticipantEvent(input({ env: { R1_MEET_INTEGRITY: 'observe' }, event: { type: 'join', participantId: 206, isHost: false, occurredAt: null } }));
    expect(fake.flags[1]).toMatchObject({ mode: 'observe', lexy: 'log_only' });
  });

  it('staff mode applies to a staff-trial booking only', async () => {
    await runR1IntegrityParticipantEvent(input({ env: { R1_MEET_INTEGRITY: 'staff' }, booking: liveBooking({ staffTrial: true }) }));
    expect(fake.flags).toHaveLength(1);
  });
});

describe('no flag', () => {
  it('for the bot, the candidate itself, before a candidate is established or present, without a session, or with the rule off', async () => {
    await runR1IntegrityParticipantEvent(input({ event: { type: 'join', participantId: BOT_PARTICIPANT, isHost: false, occurredAt: null } }));
    await runR1IntegrityParticipantEvent(input({ event: { type: 'join', participantId: CANDIDATE, isHost: false, occurredAt: null } }));
    await runR1IntegrityParticipantEvent(input({ booking: liveBooking({ sessionId: null }) }));
    // After the call (the booking completed): a join is not flagged.
    await runR1IntegrityParticipantEvent(input({ booking: liveBooking({ status: 'completed' }) }));
    call.mockResolvedValueOnce({ events: [{ type: 'join', participantId: 205 }, { type: 'join', participantId: CANDIDATE }, { type: 'leave', participantId: CANDIDATE }], botParticipantId: BOT_PARTICIPANT });
    await runR1IntegrityParticipantEvent(input());
    fake.candidates.length = 0;
    await runR1IntegrityParticipantEvent(input());
    fake.storedRules = { participant_joined: { ...speakingJoin, enabled: false } };
    await runR1IntegrityParticipantEvent(input());
    expect(fake.flags).toHaveLength(0);
    expect(push).not.toHaveBeenCalled();
  });

  it('an erased attempt: refused quietly', async () => {
    fake.erased.add(BOOKING.sessionId!);
    await runR1IntegrityParticipantEvent(input());
    expect(fake.flags).toHaveLength(0);
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe('a leave', () => {
  it("ends the joiner's open flag and pushes the clear", async () => {
    await runR1IntegrityParticipantEvent(input());
    const flag8 = fake.flags[0]!.flag8;
    await runR1IntegrityParticipantEvent(input({ event: { type: 'leave', participantId: 205, isHost: null, occurredAt: '2026-12-14T10:46:00.000Z' } }));
    expect(fake.flags[0]!.endedAt).toBe('2026-12-14T10:46:00.000Z');
    expect(push).toHaveBeenLastCalledWith(BOOKING.sessionId, { r1_meet_int_participant_joined: `clear:${flag8}:${Date.parse('2026-12-14T10:46:00.000Z')}` });
  });
});

describe('failures', () => {
  it('never throw: one closed alert, no value', async () => {
    fake.failWith = new Error('r1_integrity_db_error');
    await expect(runR1IntegrityParticipantEvent(input())).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_participant_failed', error_type: 'r1_integrity_db_error' });
    fake.failWith = new Error('connection to https://db.example.test failed for Ava');
    await runR1IntegrityParticipantEvent(input());
    expect(log.error).toHaveBeenLastCalledWith({ error_category: 'r1_integrity_participant_failed', error_type: 'unknown' });
    await runR1IntegrityParticipantEvent(input({ integrity: undefined }));
    expect(log.error).toHaveBeenLastCalledWith({ error_category: 'r1_integrity_participant_failed', error_type: 'r1_integrity_unwired' });
  });
});
