/**
 * A pretend inbound call: the server, the database, LiveKit and the bot, each with its own delay, and one
 * log of what was asked and when. Runs under vitest's fake timers. Built values only.
 */
import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import { loadPhoneInboundConfig, type PhoneInboundConfig } from '../../integrations/plivo-callback/config.js';
import { createInboundCalls, THERE_WAIT_MS, type InboundAnswer } from '../../integrations/plivo-callback/inbound.js';
import type { InboundCallStore, InboundRoute } from '../../integrations/plivo-callback/inbound-store.js';
import { createInboundRooms, type ListedRoom, type OrphanRow } from '../../integrations/livekit-phone-inbound/bridge/room.js';
import type { PhoneInboundServer, TakeOutcome, WaitOutcome } from '../../integrations/livekit-phone-inbound/server/index.js';
import { CALL_UUID, FROM, LINE, NOW, ON_ENV, SIGNING_TOKEN } from './plivo-callback-cases.js';

const id = (n: number): string => `${String(n).repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`;
export const SESSION = id(1);
export const ATTEMPT = id(2);
export const ENGAGEMENT = id(3);
export const CANDIDATE = id(4);
export const ROLE = id(5);
export const ROOM = `phone-${SESSION}`;
export const CALLER = `+${FROM}`;
export const OUR_LINE = `+${LINE}`;
export const DIGEST = createHash('sha256').update(CALLER, 'utf8').digest('hex');

export const INBOUND_ENV: Record<string, string> = {
  ...ON_ENV,
  PLIVO_AUTH_TOKEN: SIGNING_TOKEN,
  PHONE_INBOUND_BOT_ENABLED: 'on',
  PHONE_INBOUND_SIP_USER: 'trunkuser',
  PHONE_INBOUND_SIP_PASSWORD: ['Pw', 'x'.repeat(20)].join(''),
  LIVEKIT_SIP_SUBDOMAIN: 'example-sub',
  LIVEKIT_URL: 'https://livekit.example.test',
  LIVEKIT_API_KEY: 'k',
  LIVEKIT_API_SECRET: 's',
};
export const inboundConfig = (over: Record<string, string | undefined> = {}): PhoneInboundConfig =>
  loadPhoneInboundConfig({ ...INBOUND_ENV, ...over } as NodeJS.ProcessEnv);

export const BOT: InboundRoute = {
  kind: 'bot', replay: false, attemptId: ATTEMPT, epoch: 7, engagementId: ENGAGEMENT, candidateId: CANDIDATE, roleId: ROLE,
  existingSessionId: null,
};
export const recorded = (greeting: 'open' | 'closed' | 'limited' = 'open', roomName: string | null = null): InboundRoute =>
  ({ kind: 'recorded', greeting, fallback: null, roomName });

export const FAIL = Symbol('fail');
export const NEVER = Symbol('never');
/** What a step does: how long it takes and what it gives (FAIL rejects, NEVER does not settle). */
export type Step<T> = { ms?: number; value?: T | typeof FAIL | typeof NEVER };

export type Participant = { identity: string; kind: number; attributes?: Record<string, string> };
export const agent = (identity: string, name: string | null = 'phone-inbound'): Participant =>
  ({ identity, kind: 4, ...(name === null ? {} : { attributes: { 'lk.agent.name': name } }) });
export const callerLeg: Participant = { identity: 'sip-x', kind: 3 };

export interface World {
  configured: boolean;
  pilot: string[];
  take: Step<TakeOutcome>;
  sql: Step<InboundRoute>;
  registered: Step<WaitOutcome>;
  /** What waitRegistered says the second time, right before the dispatch. */
  recheck: Step<WaitOutcome>;
  /** What it says while the database is slow or fails: was the server with this call before? */
  there: Step<WaitOutcome>;
  session: Step<string | null>;
  setSession: Step<boolean>;
  room: Step<void>;
  list: Step<void>;
  dispatch: Step<void>;
  /** The bot is in the room this long after the dispatch. */
  joinMs: number;
  joins: Participant;
  inRoom: Participant[];
  mark: Step<boolean>;
  end: Array<Step<{ status: 'ended' | 'already_ended' | 'answered' | 'not_found' | 'invalid'; roomName: string | null }>>;
  bridged: Step<void>;
  keys: Step<boolean>;
  orphans: Step<OrphanRow[]>;
  rooms: ListedRoom[];
  deleting: Step<void>;
}

/** `real`: database calls that go to a database of the test instead of the steps. */
export function world(over: Partial<World> = {}, real: Partial<InboundCallStore> = {}) {
  const w: World = {
    configured: true, pilot: [DIGEST],
    take: { ms: 100, value: { claimed: true } }, sql: { ms: 200, value: BOT },
    registered: { ms: 1_300, value: 'registered' }, recheck: { ms: 20, value: 'registered' }, there: { ms: 250, value: 'timeout' },
    session: { ms: 300, value: SESSION }, setSession: { ms: 50, value: true }, room: { ms: 100 }, list: { ms: 30 },
    dispatch: { ms: 150 }, joinMs: 1_500, joins: agent('agent-new'), inRoom: [], mark: { ms: 50, value: true },
    end: [{ ms: 80, value: { status: 'ended', roomName: ROOM } }], bridged: { ms: 20 }, keys: { ms: 40, value: true },
    orphans: { ms: 40, value: [{ sessionId: SESSION, found: true, kind: 'inbound', state: 'abandoned', endedAt: NOW.toISOString() }] },
    rooms: [], deleting: { ms: 60 }, ...over,
  };
  const log: Array<{ at: number; what: string; with?: unknown }> = [];
  const notes: string[] = [];
  const steps: Array<[string, number]> = [];
  const t0 = Date.now();
  const at = (): number => Date.now() - t0;
  async function run<T>(what: string, step: Step<T>, args?: unknown): Promise<T> {
    log.push({ at: at(), what, ...(args === undefined ? {} : { with: args }) });
    if (step.value === NEVER) return new Promise(() => undefined);
    await new Promise((r) => { setTimeout(r, step.ms ?? 0); });
    if (step.value === FAIL) throw new Error(`driver text about ${CALLER}`);
    log.push({ at: at(), what: `${what}.done` });
    return step.value as T;
  }
  let waits = 0;
  let ends = 0;
  let dispatchedAt: number | null = null;

  const server: PhoneInboundServer = {
    configured: w.configured,
    take: (callUuid, from) => run('take', w.take, [callUuid, from]),
    waitRegistered: async (callUuid, untilMs) => {
      if (untilMs - Date.now() === THERE_WAIT_MS) return run('there', w.there, [callUuid]);
      const step = waits++ === 0 ? w.registered : w.recheck;
      const left = untilMs - Date.now();
      if (step.value === NEVER || (step.ms ?? 0) > left) return run('wait', { ms: left, value: 'timeout' }, [callUuid, untilMs - t0]);
      return run('wait', step, [callUuid, untilMs - t0]);
    },
    release: (callUuid) => run('release', { ms: 30 }, [callUuid]),
    pilotDigests: () => w.pilot,
  };
  const store: InboundCallStore = {
    answer: (i) => run('sql', w.sql, i),
    setSession: (...a) => run('setSession', w.setSession, a),
    markBarrier: (callUuid) => run('mark', w.mark, [callUuid]),
    markBridged: (callUuid) => run('bridged', w.bridged, [callUuid]),
    botLost: (callUuid, now) => run('keys', w.keys, [callUuid, now.toISOString()]),
    end: (callUuid, reason) => run('end', w.end[Math.min(ends++, w.end.length - 1)]!, [callUuid, reason]),
    orphanRead: (ids) => run('orphans', w.orphans, ids),
    ...real,
  };
  const rooms = createInboundRooms({
    sessions: { ensureSession: (i) => run('session', w.session, i) },
    calls: store,
    rooms: {
      createRoom: (o) => run('room', w.room, o.name),
      updateRoomMetadata: () => run('room.adopt', w.room),
      listParticipants: async (name) => {
        await run('list', w.list, name);
        const here = dispatchedAt !== null && Date.now() - dispatchedAt >= w.joinMs;
        return here ? [...w.inRoom, w.joins] : w.inRoom;
      },
    },
    dispatch: {
      createDispatch: async (name, agentName, o) => {
        await run('dispatch', w.dispatch, [name, agentName, o?.metadata]);
        dispatchedAt = Date.now();
      },
    },
    admin: {
      listRooms: async () => { await run('rooms', w.list); return w.rooms; },
      deleteRoom: (name) => run('delete', w.deleting, name),
    },
    agentName: 'phone-inbound', step: (name, ms) => steps.push([name, ms]), note: (code) => notes.push(code),
  });
  const calls = createInboundCalls({ server, store, rooms, note: (code) => notes.push(code), step: (name, ms) => steps.push([name, ms]) });

  return {
    w, calls, rooms, log, notes, steps, server,
    did: (what: string) => log.filter((l) => l.what === what),
    when: (what: string) => log.find((l) => l.what === what)?.at,
    order: () => log.filter((l) => !l.what.endsWith('.done') && l.what !== 'list' && l.what !== 'there').map((l) => l.what),
    /** Sends the request, moves the clock until it is answered, says after how many milliseconds. */
    async answer(over: { config?: PhoneInboundConfig; from?: string | null; now?: Date; clipsUsable?: boolean;
      at?: Record<number, () => void> } = {}): Promise<{ answer: InboundAnswer; ms: number }> {
      const start = Date.now();
      let got: InboundAnswer | undefined;
      let failed: unknown;
      void calls.answer({
        callUuid: CALL_UUID, from: over.from === undefined ? CALLER : over.from, to: OUR_LINE, now: over.now ?? NOW,
        startedAt: start, config: over.config ?? inboundConfig(), clipsUsable: over.clipsUsable ?? false,
      }).then((a) => { got = a; }, (e) => { failed = e; });
      for (let ms = 0; ms <= 30_000; ms += 10) {
        over.at?.[ms]?.();
        await vi.advanceTimersByTimeAsync(ms === 0 ? 0 : 10);
        if (failed) throw failed;
        if (got) return { answer: got, ms: Date.now() - start };
      }
      throw new Error('the caller was left waiting');
    },
    /** Lets everything that runs after the reply finish. */
    async after(): Promise<void> {
      await vi.advanceTimersByTimeAsync(30_000);
      let idle = false;
      void calls.idle().then(() => { idle = true; });
      await vi.advanceTimersByTimeAsync(0);
      if (!idle) throw new Error('work was left running');
    },
  };
}
