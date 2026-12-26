/**
 * 0256, the API half of a call the candidate placed. Nothing starts such a call yet; these are the doors and
 * reads the later releases use, and the proof that an outbound call sees none of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import request from 'supertest';

const db = vi.hoisted(() => ({
  inbound: null as unknown,
  inboundError: null as unknown,
  throws: false,
  hangs: false,
  rpcs: [] as Array<{ fn: string; args: Record<string, unknown> }>,
}));
const SID = '7c2a2b21-5826-4d81-b1e0-24a5f3ce3f11';
const ROOM = `phone-${SID}`;

vi.mock('../lib/supabase.js', () => {
  const query = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'in', 'order', 'limit']) q[m] = () => q;
    q.maybeSingle = async () => (table === 'call_sessions'
      ? { data: { id: SID, candidate_id: 'candidate-1', role_id: 'role-1', status: 'waiting', external_call_id: ROOM }, error: null }
      : { data: { title: 'Phone role', jd: '', required_skills: [], screening_template: [], interviewer_instructions: '' }, error: null });
    q.single = async () => ({ data: { name: 'Phone Candidate', parsed: null }, error: null });
    return q;
  };
  return {
    RESUME_BUCKET: 'resumes_v2',
    supabase: {
      from: query,
      rpc: async (fn: string, args: Record<string, unknown>) => {
        db.rpcs.push({ fn, args });
        if (fn !== 'phone_session_inbound_context') return { data: null, error: null };
        if (db.throws) throw new Error('network');
        if (db.hangs) return new Promise(() => {});
        return { data: db.inbound, error: db.inboundError };
      },
    },
  };
});

import {
  createPhoneWorkerRouter,
  PHONE_INBOUND_DEFERRALS,
  PHONE_INBOUND_UNBRIDGED_REASONS,
  requireWorkerPhoneAuth,
} from '../routes/phone-worker.js';
import { INBOUND_CONTEXT_TIMEOUT_MS, resolveWorkerContext } from '../lib/worker-context.js';
import {
  legStillPresent,
  recoveredEventType,
  runPhoneReconciliation,
  SIP_PARTICIPANT_KIND,
} from '../integrations/livekit-phone/reconciliation.js';
import { createLiveKitRoomReader } from '../integrations/livekit-phone/stores.js';
import { createPhoneIngressHealth, loadLiveKitPhoneConfig } from '../integrations/livekit-phone/index.js';
import { reducePhoneProgress, type RawEngagementRow } from '../lib/candidate-phone-progress.js';
import { viewerPhoneStateReason } from '../lib/candidate-facts/status-key.js';

const ATTEMPT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SECRET = 'phone-worker-secret-0123456789abcdefghij';
const NOW = new Date('2026-08-01T06:00:00.000Z');
let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.WORKER_CONTEXT_SECRET;
  process.env.WORKER_CONTEXT_SECRET = SECRET;
  db.rpcs.length = 0;
  Object.assign(db, { inbound: null, inboundError: null, throws: false, hangs: false });
});
afterEach(() => {
  if (savedSecret === undefined) delete process.env.WORKER_CONTEXT_SECRET;
  else process.env.WORKER_CONTEXT_SECRET = savedSecret;
});

function app(over: Record<string, unknown> = {}) {
  const applyEvent = vi.fn(async () => ({ status: 'applied', applied: true, duplicate: false }));
  const endInboundUnbridged = vi.fn(async () => ({ status: 'ended', roomName: ROOM }) as { status: string; roomName: string | null });
  const deletePhoneRoom = vi.fn(async () => undefined);
  const server = express();
  server.use(express.json());
  server.use('/w', createPhoneWorkerRouter({
    stores: { applyEvent, heartbeatAttemptByEpoch: vi.fn(async () => ({ status: 'ok' })) } as never,
    resolveEngagement: vi.fn(async () => ({ engagementId: SID, engagementState: 'dialing', version: 1, sessionId: SID })) as never,
    configSource: { PHONE_SCREENING_ENABLED: 'true' } as NodeJS.ProcessEnv,
    now: () => NOW,
    endInboundUnbridged,
    deletePhoneRoom,
    ...over,
  } as never));
  return { server, applyEvent, endInboundUnbridged, deletePhoneRoom };
}

const post = (server: express.Express, path: string, body: unknown, secret: string | null = SECRET) => {
  const r = request(server).post(`/w${path}`);
  if (secret !== null) r.set('Authorization', `Bearer ${secret}`);
  return r.send(body as object);
};

describe('POST /attempt/:attemptId/inbound-unbridged', () => {
  const url = `/attempt/${ATTEMPT}/inbound-unbridged`;

  it.each(PHONE_INBOUND_UNBRIDGED_REASONS)('ends the attempt for %s and deletes the room it had', async (reason) => {
    const h = app();
    const res = await post(h.server, url, { reason });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'ended' });
    expect(h.endInboundUnbridged).toHaveBeenCalledWith({ attemptId: ATTEMPT, reason, now: NOW });
    expect(h.deletePhoneRoom).toHaveBeenCalledTimes(1);
    expect(h.deletePhoneRoom).toHaveBeenCalledWith(ROOM);
  });

  it.each([
    ['no body', {}],
    ['a reason only the server uses', { reason: 'lease_reclaimed' }],
    ['a reason that is not text', { reason: ['worker_no_join'] }],
    ['an extra key', { reason: 'worker_no_join', attempt_id: ATTEMPT }],
  ])('refuses %s with 400 before the database', async (_name, body) => {
    const h = app();
    const res = await post(h.server, url, body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: 'invalid_request' });
    expect(h.endInboundUnbridged).not.toHaveBeenCalled();
  });

  it('refuses an attempt id that is not a uuid', async () => {
    const h = app();
    expect((await post(h.server, '/attempt/not-a-uuid/inbound-unbridged', { reason: 'worker_no_join' })).status).toBe(400);
    expect(h.endInboundUnbridged).not.toHaveBeenCalled();
  });

  it('is behind the worker secret and the master switch', async () => {
    const h = app();
    expect((await post(h.server, url, { reason: 'worker_no_join' }, null)).status).toBe(401);
    expect((await post(h.server, url, { reason: 'worker_no_join' }, 'x'.repeat(40))).status).toBe(403);
    const off = app({ configSource: {} });
    expect((await post(off.server, url, { reason: 'worker_no_join' })).status).toBe(503);
    expect(h.endInboundUnbridged).not.toHaveBeenCalled();
    expect(off.endInboundUnbridged).not.toHaveBeenCalled();
  });

  it.each(['already_ended', 'answered', 'not_found'])('%s: says so and leaves the room alone', async (status) => {
    // already_ended carries the room name too, but by then the session may serve the next call.
    const h = app({ endInboundUnbridged: vi.fn(async () => ({ status, roomName: ROOM })) });
    const res = await post(h.server, url, { reason: 'worker_refused' });
    expect(res.body).toEqual({ ok: true, status });
    expect(h.deletePhoneRoom).not.toHaveBeenCalled();
  });

  it('a room that cannot be deleted is not a failure; a database failure is a bare 500', async () => {
    const kept = app({ deletePhoneRoom: vi.fn(async () => { throw new Error('twirp secret'); }) });
    expect((await post(kept.server, url, { reason: 'worker_no_join' })).body).toEqual({ ok: true, status: 'ended' });
    const broken = app({ endInboundUnbridged: vi.fn(async () => { throw new Error('row 9990000001'); }) });
    const res = await post(broken.server, url, { reason: 'worker_no_join' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'phone_inbound_unbridged_error' });
  });

  it('exports the one worker auth check for the routers beside this one', () => {
    expect(typeof requireWorkerPhoneAuth).toBe('function');
  });
});

describe('/events: inbound_deferral', () => {
  const body = (over: Record<string, unknown>) => ({ attempt_id: ATTEMPT, event_type: 'candidate.deferred_pre_disclosure', epoch: 0, ...over });
  const sent = (h: ReturnType<typeof app>) => (h.applyEvent.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0];

  it.each(PHONE_INBOUND_DEFERRALS)('forwards %s with the deferral', async (value) => {
    const h = app();
    expect((await post(h.server, '/events', body({ inbound_deferral: value }))).status).toBe(200);
    expect(sent(h).metadata).toEqual({ inbound_deferral: value });
  });

  it('without the field the event is posted exactly as before', async () => {
    const h = app();
    await post(h.server, '/events', body({}));
    expect(sent(h)).not.toHaveProperty('metadata');
  });

  it('is not forwarded with any other event', async () => {
    const h = app();
    await post(h.server, '/events', body({ event_type: 'candidate.wrong_number', inbound_deferral: 'busy' }));
    expect(sent(h)).not.toHaveProperty('metadata');
  });

  it('refuses any other value', async () => {
    const h = app();
    expect((await post(h.server, '/events', body({ inbound_deferral: 'later' }))).status).toBe(400);
    expect(h.applyEvent).not.toHaveBeenCalled();
  });
});

describe('the worker context of an inbound call', () => {
  const fields = async (room = ROOM) => {
    const r = await resolveWorkerContext(SID, room);
    if (!r.ok) throw new Error('context refused');
    const c = r.context as unknown as Record<string, unknown>;
    return Object.fromEntries(['call_direction', 'inbound_dialled_before', 'inbound_no_dial'].filter((k) => k in c).map((k) => [k, c[k]]));
  };

  it('sends the three facts, each only when true', async () => {
    db.inbound = { call_direction: 'inbound', inbound_dialled_before: true, inbound_no_dial: true };
    expect(await fields()).toEqual({ call_direction: 'inbound', inbound_dialled_before: true, inbound_no_dial: true });
    db.inbound = { call_direction: 'inbound', inbound_dialled_before: false, inbound_no_dial: null };
    expect(await fields()).toEqual({ call_direction: 'inbound' });
    expect(db.rpcs.filter((c) => c.fn === 'phone_session_inbound_context')[0]!.args).toEqual({ p_session_id: SID });
  });

  it('an outbound call, an older database and a failed read carry none of them', async () => {
    for (const answer of [{}, null, 'inbound', { inbound_no_dial: true }, { call_direction: 'outbound', inbound_no_dial: true }]) {
      db.inbound = answer;
      expect(await fields()).toEqual({});
    }
    db.inbound = { call_direction: 'inbound' };
    db.inboundError = { message: 'function does not exist' };
    expect(await fields()).toEqual({});
    db.inboundError = null;
    db.throws = true;
    expect(await fields()).toEqual({});
  });

  it('a read that hangs costs a call at most the time limit, never its context, and is logged by a fixed code', async () => {
    const lines: string[] = [];
    const out = [process.stdout, process.stderr].map((s) => vi.spyOn(s, 'write').mockImplementation((chunk) => { lines.push(String(chunk)); return true; }));
    const con = (['log', 'warn', 'error', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => { lines.push(a.join(' ')); }));
    vi.useFakeTimers();
    try {
      expect(INBOUND_CONTEXT_TIMEOUT_MS).toBeLessThanOrEqual(1000);
      db.hangs = true;
      let settled = false;
      const pending = resolveWorkerContext(SID, ROOM).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(INBOUND_CONTEXT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const r = await pending;
      expect(r).toMatchObject({ ok: true, context: { session_id: SID, room_name: ROOM, role_title: 'Phone role' } });
      expect(r.ok && 'call_direction' in r.context).toBe(false);
      db.hangs = false;
      db.throws = true;
      await resolveWorkerContext(SID, ROOM);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      [...out, ...con].forEach((s) => s.mockRestore());
    }
    expect(lines.filter((l) => l.includes('inbound_context_timeout'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('inbound_context_failed'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('network');
  });
});

describe('reconciliation of an inbound attempt', () => {
  const inbound = {
    attemptId: ATTEMPT, engagementId: SID, epoch: 1, roomName: ROOM, attemptState: 'human', engagementState: 'in_call', kind: 'inbound',
  } as const;
  const sweep = async (due: object, participants: Array<{ identity: string; kind?: number }>) => {
    const applyEvent = vi.fn(async () => ({ status: 'applied', applied: true, duplicate: false }));
    await runPhoneReconciliation({
      config: loadLiveKitPhoneConfig({ PHONE_SCREENING_ENABLED: 'true', LIVEKIT_API_KEY: 'a-real-key', LIVEKIT_API_SECRET: 'a-real-secret' } as NodeJS.ProcessEnv),
      attempts: { listDueAttempts: async () => [due] },
      rooms: { listParticipants: async () => participants },
      stores: { applyEvent },
      health: createPhoneIngressHealth(),
    } as never, { now: NOW });
    return applyEvent;
  };

  it('is present while any SIP participant is in the room: LiveKit named the leg, not us', async () => {
    const caller = [{ identity: 'sip_caller', kind: SIP_PARTICIPANT_KIND }, { identity: 'agent', kind: 4 }];
    expect(await sweep(inbound, caller)).not.toHaveBeenCalled();
    // An outbound attempt is still judged by our own identity.
    expect(await sweep({ ...inbound, kind: 'initial' }, caller)).toHaveBeenCalledTimes(1);
  });

  it('is gone when only the agent is left', async () => {
    expect(await sweep(inbound, [{ identity: 'agent', kind: 4 }])).toHaveBeenCalledTimes(1);
    expect(legStillPresent(inbound, [{ identity: `phone-${ATTEMPT}` }])).toBe(false);
  });

  it('before the answer it says nothing: there was no ring of ours to time out', async () => {
    expect(recoveredEventType('dialing', 'admitted', 'inbound')).toBeNull();
    expect(recoveredEventType('dialing', 'admitted', 'initial')).toBe(recoveredEventType('dialing', 'admitted'));
    expect(recoveredEventType('dialing', 'admitted')).not.toBeNull();
    expect(await sweep({ ...inbound, engagementState: 'dialing', attemptState: 'admitted' }, [])).not.toHaveBeenCalled();
  });

  it('SIP is the SDK\'s own participant kind', async () => {
    const { ParticipantInfo } = await import('livekit-server-sdk');
    expect(ParticipantInfo.fromJson({ kind: 'SIP' }).kind).toBe(SIP_PARTICIPANT_KIND);
  });

  it('the room reader passes identity and kind only', async () => {
    const reader = createLiveKitRoomReader({
      listParticipants: async () => [
        { identity: 'a', kind: 3, attributes: { 'sip.phoneNumber': '+10000000000' } }, { identity: 'b', kind: 'SIP' },
      ] as never,
    } as never);
    expect(await reader.listParticipants(ROOM)).toEqual([{ identity: 'a', kind: 3 }, { identity: 'b' }]);
  });
});

describe('the candidate page', () => {
  const T = (h: number): string => new Date(NOW.getTime() + h * 3_600_000).toISOString();
  const reasonOf = (over: Partial<RawEngagementRow>) =>
    reducePhoneProgress([{ candidate_id: 'c', cycle_number: 1, created_at: T(0), state: 'awaiting_retry', state_reason: null, phone_call_attempts: [], ...over }])
      .get('c')!;
  const call = (h: number, over: object = {}) => ({ state: 'ended', abandon_reason: null, outcome_class: 'wrong_number', admitted_at: T(h), answered_at: T(h), kind: 'inbound', inbound_note: 'wrong_person', ...over });

  it('says what an inbound caller said, while it is the newest call of the open cycle', () => {
    const first = reasonOf({ phone_call_attempts: [call(2), { ...call(1), kind: 'initial', inbound_note: null }] });
    expect(first.phone_state_reason).toBe('inbound_wrong_person');
    // The inbound call is not a dial; the outbound one before it is.
    expect(first.dial_count).toBe(1);
    expect(reasonOf({ phone_call_attempts: [call(1), { ...call(2), kind: 'initial', inbound_note: null }] }).phone_state_reason).toBeNull();
    expect(reasonOf({ state: 'cancelled', state_reason: 'hr_cancelled', phone_call_attempts: [call(1)] }).phone_state_reason).toBe('hr_cancelled');
  });

  it('separates an opt-out on their own call from one on ours', () => {
    const optOut = { state: 'opted_out', state_reason: 'candidate_opt_out' };
    expect(reasonOf({ ...optOut, phone_call_attempts: [call(1, { inbound_note: 'opt_out_inbound' })] }).phone_state_reason).toBe('inbound_opt_out');
    expect(reasonOf({ ...optOut, phone_call_attempts: [call(1, { kind: 'initial', inbound_note: null })] }).phone_state_reason).toBe('candidate_opt_out');
  });

  it('shows the two reasons of a cycle nobody dials, and none of the four to a viewer', () => {
    for (const reason of ['inbound_waiting', 'inbound_opted_out']) {
      expect(reasonOf({ state: 'eligible', state_reason: reason }).phone_state_reason).toBe(reason);
    }
    for (const reason of ['inbound_waiting', 'inbound_opted_out', 'inbound_wrong_person', 'inbound_opt_out']) {
      expect(viewerPhoneStateReason(reason), reason).toBeNull();
    }
  });
});

describe('the worker uses the same words', () => {
  const py = (name: string): string =>
    readFileSync(fileURLToPath(new URL(`../../../voice-livekit/${name}`, import.meta.url)), 'utf8');
  const phone = py('phone.py');
  const persistence = py('persistence.py');
  // The worker half ships as its own change; until it is here there is nothing to compare.
  const worker = phone.includes('INBOUND_UNBRIDGED_REASONS');

  it.skipIf(!worker)('reasons, deferrals and context fields', () => {
    const set = /INBOUND_UNBRIDGED_REASONS\s*=\s*frozenset\(\{([^}]*)\}\)/.exec(phone);
    expect([...set![1]!.matchAll(/"(\w+)"/g)].map((m) => m[1]).sort()).toEqual([...PHONE_INBOUND_UNBRIDGED_REASONS].sort());
    const deferrals = [...phone.matchAll(/^INBOUND_DEFERRAL_\w+\s*=\s*"(\w+)"/gm)].map((m) => m[1]);
    expect(deferrals.sort()).toEqual([...PHONE_INBOUND_DEFERRALS].sort());
    expect(phone).toContain('"inbound_deferral"');
    for (const field of ['call_direction', 'inbound_dialled_before', 'inbound_no_dial']) {
      expect(persistence, field).toContain(`data.get("${field}")`);
    }
    expect(phone).toContain('/inbound-unbridged');
  });
});
