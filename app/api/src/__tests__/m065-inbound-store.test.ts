/** The database calls of an inbound call: the names and arguments the SQL has, every answer, every fault. */
import { readdirSync, readFileSync } from 'node:fs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInboundCallStore, type InboundCallStore } from '../integrations/plivo-callback/inbound-store.js';
import { CALL_UUID, NOW } from './support/plivo-callback-cases.js';
import { ATTEMPT, CALLER, CANDIDATE, DIGEST, ENGAGEMENT, OUR_LINE, ROLE, ROOM, SESSION } from './support/inbound-world.js';

const ERROR = 'plivo_callback_store_error';
const SQL = readFileSync(new URL('../../../supabase/migrations/0256_phone_inbound_screening.sql', import.meta.url), 'utf8');

function setup(answer: unknown, how: 'data' | 'error' | 'throw' | 'never' = 'data') {
  const calls: Array<[string, Record<string, unknown>]> = [];
  let aborted = false;
  const client = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.push([name, args]);
      const p: Promise<unknown> & { abortSignal?: (s: AbortSignal) => unknown } = how === 'never' ? new Promise(() => undefined)
        : how === 'throw' ? Promise.reject(new Error(`socket ${CALLER}`))
          : Promise.resolve(how === 'error' ? { data: null, error: { message: `near ${CALLER}` } } : { data: answer, error: null });
      p.abortSignal = (s) => { s.addEventListener('abort', () => { aborted = true; }); return p; };
      return p;
    },
  } as unknown as SupabaseClient;
  return { store: createInboundCallStore(client), calls, aborted: () => aborted };
}
const ask = (s: InboundCallStore) => s.answer({
  callUuid: CALL_UUID, from: CALLER, to: OUR_LINE, now: NOW, honourHalt: true, audience: 'pilot', allowDigests: [DIGEST],
  unknownClips: false, infoCalls: true,
});
const each: Array<[string, (s: InboundCallStore) => Promise<unknown>]> = [
  ['phone_inbound_answer', ask],
  ['phone_inbound_set_session', (s) => s.setSession(CALL_UUID, SESSION)],
  ['phone_inbound_mark_barrier', (s) => s.markBarrier(CALL_UUID, NOW)],
  ['end_phone_inbound_attempt_for_call', (s) => s.end(CALL_UUID, 'deadline', NOW)],
  ['phone_inbound_orphan_read', (s) => s.orphanRead([SESSION])],
];
afterEach(() => { vi.useRealTimers(); });

describe('against the SQL', () => {
  for (const [name, run] of each) {
    it(`${name}: exists, and is called with exactly its arguments`, async () => {
      const declared = new RegExp(`create or replace function screening_v2\\.${name}\\(([^)]*)\\)`, 'i').exec(SQL);
      expect(declared).not.toBeNull();
      const t = setup(null);
      await run(t.store).catch(() => undefined);
      expect(t.calls.map(([n]) => n)).toEqual([name]);
      expect(Object.keys(t.calls[0]![1]).sort()).toEqual([...declared![1]!.matchAll(/\bp_[a-z_]+/g)].map((m) => m[0]).sort());
    });
  }
  // These two come with the next migration; the check starts by itself as soon as it is in the tree.
  const folder = new URL('../../../supabase/migrations/', import.meta.url);
  const later = readdirSync(folder).filter((f) => f > '0256_z').map((f) => readFileSync(new URL(f, folder), 'utf8')).join('\n');
  for (const [name, run] of [
    ['phone_inbound_mark_bridged', (s) => s.markBridged(CALL_UUID)],
    ['phone_inbound_bot_lost', (s) => s.botLost(CALL_UUID, NOW)],
  ] as typeof each) {
    const declared = new RegExp(`create or replace function screening_v2\\.${name}\\(([^)]*)\\)`, 'i').exec(later);
    it.skipIf(declared === null)(`${name}: is called with its arguments, and with no other`, async () => {
      const t = setup(null);
      await run(t.store).catch(() => undefined);
      expect(t.calls.map(([n]) => n)).toEqual([name]);
      const args = declared![1]!.split(',').map((a) => a.trim());
      const nameOf = (a: string) => a.split(/\s+/)[0]!;
      const sent = Object.keys(t.calls[0]![1]);
      // An argument with a default may be left out: `p_now timestamptz default now()`.
      expect(sent).toEqual(expect.arrayContaining(args.filter((a) => !/\bdefault\b/i.test(a)).map(nameOf)));
      expect(args.map(nameOf)).toEqual(expect.arrayContaining(sent));
    });
  }
  it('every reason this side gives is one the SQL accepts', () => {
    for (const reason of ['caller_left', 'deadline', 'barrier', 'room_error', 'session_error', 'dial_failed', 'replay', 'worker_no_join']) {
      expect(SQL).toContain(`'${reason}'`);
    }
  });
});

describe('answers', () => {
  const bot = {
    status: 'ok', replay: false, route: 'bot', attempt_id: ATTEMPT, epoch: 3, engagement_id: ENGAGEMENT,
    candidate_id: CANDIDATE, role_id: null, existing_session_id: SESSION,
  };
  it('bot, recorded, clips and invalid', async () => {
    expect(await ask(setup(bot).store)).toEqual({
      kind: 'bot', replay: false, attemptId: ATTEMPT, epoch: 3, engagementId: ENGAGEMENT, candidateId: CANDIDATE, roleId: null,
      existingSessionId: SESSION,
    });
    expect(await ask(setup({ ...bot, replay: true, role_id: ROLE }).store)).toMatchObject({ replay: true, roleId: ROLE });
    expect(await ask(setup({ status: 'ok', route: 'recorded', greeting: 'limited', bot_fallback: 'capacity' }).store))
      .toEqual({ kind: 'recorded', greeting: 'limited', fallback: 'capacity', roomName: null });
    expect(await ask(setup({ status: 'ok', route: 'recorded', greeting: 'open', room_name: ROOM }).store)).toMatchObject({ roomName: ROOM });
    expect(await ask(setup({ status: 'ok', route: 'unknown_clips', greeting: 'open' }).store)).toEqual({ kind: 'unknown_clips' });
    expect(await ask(setup({ status: 'invalid' }).store)).toEqual({ kind: 'invalid' });
  });
  it('anything else is refused, never guessed', async () => {
    for (const bad of [
      null, 'ok', [], {}, { status: 'ok' }, { status: 'ok', route: 'recorded' }, { status: 'ok', route: 'recorded', greeting: 'hi' },
      { ...bot, route: 'BOT' }, { ...bot, attempt_id: 'x' }, { ...bot, epoch: '3' }, { ...bot, engagement_id: null },
      { ...bot, existing_session_id: 'x' },
    ]) {
      await expect(ask(setup(bad).store), JSON.stringify(bad)).rejects.toThrow(ERROR);
    }
  });
  it('the small ones', async () => {
    for (const [status, value] of [['ok', true], ['not_live', false]] as const) {
      expect(await setup({ status }).store.setSession(CALL_UUID, SESSION)).toBe(value);
      expect(await setup({ status }).store.markBarrier(CALL_UUID, NOW)).toBe(value);
    }
    const lost = setup({ status: 'ok' });
    expect(await lost.store.botLost(CALL_UUID, NOW)).toBe(true);
    expect(lost.calls).toEqual([['phone_inbound_bot_lost', { p_call_uuid: CALL_UUID, p_now: NOW.toISOString() }]]);
    expect(await setup({ status: 'not_found' }).store.botLost(CALL_UUID, NOW)).toBe(false);
    for (const bad of [null, {}, { status: 'yes' }]) await expect(setup(bad).store.botLost(CALL_UUID, NOW)).rejects.toThrow(ERROR);
    await expect(setup({ status: 'invalid' }).store.setSession(CALL_UUID, SESSION)).rejects.toThrow(ERROR);
    expect(await setup({ status: 'ended', room_name: ROOM }).store.end(CALL_UUID, 'deadline', NOW)).toEqual({ status: 'ended', roomName: ROOM });
    expect(await setup({ status: 'not_found' }).store.end(CALL_UUID, 'deadline', NOW)).toEqual({ status: 'not_found', roomName: null });
    await expect(setup({ status: 'maybe' }).store.end(CALL_UUID, 'deadline', NOW)).rejects.toThrow(ERROR);
    const row = { session_id: SESSION, found: true, kind: 'inbound', state: 'abandoned', ended_at: NOW.toISOString() };
    expect(await setup([row]).store.orphanRead([SESSION])).toEqual(
      [{ sessionId: SESSION, found: true, kind: 'inbound', state: 'abandoned', endedAt: NOW.toISOString() }]);
    await expect(setup({}).store.orphanRead([SESSION])).rejects.toThrow(ERROR);
  });
});

describe('faults', () => {
  it('one bare code, whatever the driver says', async () => {
    for (const [, run] of [...each, ['', (s: InboundCallStore) => s.markBridged(CALL_UUID)] as const, ['', (s: InboundCallStore) => s.botLost(CALL_UUID, NOW)] as const]) {
      for (const how of ['error', 'throw'] as const) {
        const error = await run(setup(null, how).store).then(() => null, (e: Error) => e);
        expect(error?.message).toBe(ERROR);
        expect(error?.cause).toBeUndefined();
      }
    }
  });
  it('a call that never answers is given up, and the request is dropped', async () => {
    vi.useFakeTimers();
    for (const [name, run] of each) {
      const t = setup(null, 'never');
      let failed = false;
      run(t.store).catch(() => { failed = true; });
      await vi.advanceTimersByTimeAsync(name === 'phone_inbound_answer' ? 9_999 : 4_999);
      expect(failed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect([failed, t.aborted()]).toEqual([true, true]);
    }
  });
});
