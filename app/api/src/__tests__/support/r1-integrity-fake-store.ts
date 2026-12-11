/**
 * An in-memory R1IntegrityStore for the integrity route, ask and participant tests. It mirrors the
 * database rules the real store relies on (0173, proven on real Postgres by
 * app/supabase/tests/r1_integrity_assert.sql): detection-id idempotency, the epoch fence on inserts,
 * the erase refusal, set-once decisions, the claim cap and cooldown (the same-person group shares one
 * count), and the newest ask/clear events.
 */
import { randomUUID } from 'node:crypto';
import type {
  R1IntegrityAskEvent,
  R1IntegrityBooking,
  R1IntegrityBot,
  R1IntegrityCandidateRow,
  R1IntegrityFlag,
  R1IntegrityNewFlag,
  R1IntegrityRecording,
  R1IntegrityStore,
} from '../../lib/r1/meet/integrity/store.js';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface FakeIntegrity {
  readonly store: R1IntegrityStore;
  readonly bookings: Map<string, R1IntegrityBooking>;
  readonly bindings: Map<string, { epoch: number; recallBotId: string }>;
  readonly flags: Mutable<R1IntegrityFlag & { measured: unknown; thresholds: unknown; ruleVersion: string; engine: string }>[];
  readonly interventions: Record<string, unknown>[];
  readonly candidates: { bookingId: string; recallBotId: string; sessionId: string | null; epoch: number; row: R1IntegrityCandidateRow }[];
  readonly health: Map<string, Record<string, unknown>>;
  readonly recordings: Map<string, R1IntegrityRecording>;
  /** Sessions whose recording is erased (or asked to be): every insert is refused. */
  readonly erased: Set<string>;
  /** M044 S03 (0175): the bots, by Recall bot id, with 0175's rules (insert once, `ok` final). */
  readonly bots: Map<string, Mutable<R1IntegrityBot>>;
  storedRules: unknown;
  /** Every store method called, in order. */
  readonly calls: string[];
  /** When set, every store call throws this. */
  failWith: Error | null;
  /** Contracts 1.6 R28: when set, only `ruleCounts` throws this (the bind itself succeeds). */
  ruleCountsFailWith: Error | null;
}

const SAME_PERSON = new Set(['voice_mismatch', 'face_mismatch', 'identity_after_rejoin', 'speech_without_lip_movement']);

export function createFakeIntegrity(): FakeIntegrity {
  const fake: FakeIntegrity = {
    store: undefined as unknown as R1IntegrityStore,
    bookings: new Map(),
    bindings: new Map(),
    flags: [],
    interventions: [],
    candidates: [],
    health: new Map(),
    recordings: new Map(),
    erased: new Set(),
    bots: new Map(),
    storedRules: null,
    calls: [],
    failWith: null,
    ruleCountsFailWith: null,
  };
  const call = (name: string): void => {
    fake.calls.push(name);
    if (fake.failWith !== null) throw fake.failWith;
  };
  const erased = (sessionId: string | null): boolean => sessionId !== null && fake.erased.has(sessionId);
  const freeze = (flag: R1IntegrityFlag): R1IntegrityFlag => Object.freeze({ ...flag });

  const store: R1IntegrityStore = {
    async booking(id) {
      call('booking');
      return fake.bookings.get(id) ?? null;
    },
    async liveBookings() {
      call('liveBookings');
      return [...fake.bookings.values()].filter((b) => b.recallBotId !== null
        && ['bot_scheduled', 'bot_joining', 'human_present', 'in_call'].includes(b.status));
    },
    async bind({ bookingId, recallBotId, newSocket, epoch, nowIso }) {
      call('bind');
      if (newSocket === (epoch !== null)) return { status: 'invalid_request' };
      const current = fake.bindings.get(bookingId);
      if (newSocket) {
        const next = { epoch: (current?.epoch ?? 0) + 1, recallBotId };
        fake.bindings.set(bookingId, next);
        // 0176 (contracts 1.6 R27): the older sockets' open live flags end now, superseded.
        for (const f of fake.flags) {
          if (f.bookingId !== bookingId || f.origin !== 'live' || f.epoch === null || f.epoch >= next.epoch || f.endedAt !== null) continue;
          f.endedAt = new Date(Math.max(Date.parse(nowIso), Date.parse(f.startedAt))).toISOString();
          f.measured = { ...(f.measured as Record<string, unknown>), ended_by: 'superseded' };
        }
        return { status: 'ok', epoch: next.epoch };
      }
      if (current === undefined || current.epoch !== epoch || current.recallBotId !== recallBotId) return { status: 'stale_epoch' };
      return { status: 'ok', epoch: current.epoch };
    },
    async ruleCounts(bookingId, beforeEpoch) {
      call('ruleCounts');
      if (fake.ruleCountsFailWith !== null) throw fake.ruleCountsFailWith;
      const counts: Record<string, number> = {};
      for (const f of fake.flags) {
        if (f.bookingId !== bookingId || f.origin !== 'live' || f.epoch === null || f.epoch >= beforeEpoch) continue;
        counts[f.ruleId] = (counts[f.ruleId] ?? 0) + 1;
      }
      return counts;
    },
    async binding(bookingId) {
      call('binding');
      return fake.bindings.get(bookingId) ?? null;
    },
    async candidateMap(bookingId, recallBotId) {
      call('candidateMap');
      const seen = new Set<number>();
      const out: R1IntegrityCandidateRow[] = [];
      for (const entry of [...fake.candidates].reverse()) {
        if (entry.bookingId !== bookingId || entry.recallBotId !== recallBotId || seen.has(entry.row.participantId)) continue;
        seen.add(entry.row.participantId);
        out.push(entry.row);
      }
      return out;
    },
    async insertCandidate(input) {
      call('insertCandidate');
      if (erased(input.sessionId)) return 'erased';
      if (fake.bindings.get(input.bookingId)?.epoch !== input.epoch) return 'stale_epoch';
      fake.candidates.push({ ...input });
      return 'ok';
    },
    async insertFlag(flag: R1IntegrityNewFlag) {
      call('insertFlag');
      if (erased(flag.sessionId)) return { status: 'erased' };
      if (flag.epoch !== null && fake.bindings.get(flag.bookingId)?.epoch !== flag.epoch) return { status: 'stale_epoch' };
      const existing = fake.flags.find((f) => f.detectionId === flag.detectionId);
      if (existing !== undefined) return { status: 'duplicate', flag: freeze(existing) };
      const id = randomUUID();
      const row = {
        id,
        flag8: id.slice(0, 8),
        sessionId: flag.sessionId,
        roundId: flag.roundId,
        bookingId: flag.bookingId,
        origin: flag.origin,
        detectionId: flag.detectionId,
        epoch: flag.epoch,
        ruleId: flag.ruleId,
        ruleVersion: flag.ruleVersion,
        engine: flag.engine,
        participantRole: flag.participantRole,
        participantId: flag.participantId,
        mode: flag.mode,
        startedAt: new Date(Date.parse(flag.startedAt)).toISOString(),
        endedAt: flag.endedAt === null ? null : new Date(Date.parse(flag.endedAt)).toISOString(),
        evidenceMask: 0,
        askClaimedAt: null,
        lexy: null,
        lexyClearedAt: null,
        measured: flag.measured,
        thresholds: flag.thresholds,
      };
      fake.flags.push(row);
      return { status: 'created', flag: freeze(row) };
    },
    async flagByDetection(detectionId) {
      call('flagByDetection');
      const flag = fake.flags.find((f) => f.detectionId === detectionId);
      return flag === undefined ? null : freeze(flag);
    },
    async flagBySessionFlag8(sessionId, flag8) {
      call('flagBySessionFlag8');
      const flag = fake.flags.find((f) => f.sessionId === sessionId && f.flag8 === flag8);
      return flag === undefined ? null : freeze(flag);
    },
    async flagByBookingFlag8(bookingId, flag8) {
      call('flagByBookingFlag8');
      const found = fake.flags.filter((f) => f.bookingId === bookingId && f.flag8 === flag8);
      return found.length === 1 ? freeze(found[0]!) : null;
    },
    async openFlags(sessionId, ruleId, participantId) {
      call('openFlags');
      return fake.flags.filter((f) => f.sessionId === sessionId && f.ruleId === ruleId && f.endedAt === null
        && f.participantId === participantId).map(freeze);
    },
    async endFlag(flagId, endedAt, measured) {
      call('endFlag');
      const flag = fake.flags.find((f) => f.id === flagId);
      if (flag === undefined || flag.endedAt !== null) return false;
      flag.endedAt = new Date(Date.parse(endedAt)).toISOString();
      if (measured !== null) flag.measured = measured;
      return true;
    },
    async claimAsk(flagId, maxPerInterview, cooldownS, nowIso) {
      call('claimAsk');
      const flag = fake.flags.find((f) => f.id === flagId);
      if (flag === undefined) return 'not_found';
      if (flag.askClaimedAt !== null) return 'duplicate';
      const group = SAME_PERSON.has(flag.ruleId) ? SAME_PERSON : new Set([flag.ruleId]);
      const used = fake.flags.filter((f) => f.sessionId === flag.sessionId && group.has(f.ruleId)
        && (f.askClaimedAt !== null || fake.interventions.some((i) => i.flag_id === f.id && i.outcome != null)));
      const cap = group.size > 1 ? Math.min(maxPerInterview, 1) : maxPerInterview;
      if (used.length >= cap) return 'capped';
      const last = used.map((f) => Date.parse(f.askClaimedAt ?? '')).filter(Number.isFinite).sort((a, b) => b - a)[0];
      if (last !== undefined && Date.parse(nowIso) < last + cooldownS * 1000) return 'cooldown';
      flag.askClaimedAt = nowIso;
      return 'claimed';
    },
    async setLexy(flagId, lexy, atIso) {
      call('setLexy');
      const flag = fake.flags.find((f) => f.id === flagId);
      if (flag === undefined || flag.lexy !== null) return false;
      flag.lexy = lexy;
      void atIso;
      return true;
    },
    async setCleared(flagId, atIso) {
      call('setCleared');
      const flag = fake.flags.find((f) => f.id === flagId);
      if (flag === undefined || flag.lexyClearedAt !== null) return false;
      flag.lexyClearedAt = atIso;
      return true;
    },
    async storedRules() {
      call('storedRules');
      return fake.storedRules;
    },
    async askEvents(sessionId, ruleId) {
      call('askEvents');
      const events: R1IntegrityAskEvent[] = [];
      for (const f of fake.flags) {
        if (f.sessionId !== sessionId || f.ruleId !== ruleId || f.askClaimedAt === null) continue;
        if (f.lexy !== null && f.lexy !== 'asked' && f.lexy !== 'log_only') continue;
        const speech = f.mode === 'on' ? 'say' : 'log';
        events.push({ kind: 'ask', flag8: f.flag8, ms: Date.parse(f.startedAt), speech });
        if (f.lexyClearedAt !== null && f.endedAt !== null) events.push({ kind: 'clear', flag8: f.flag8, ms: Date.parse(f.endedAt), speech });
      }
      return events;
    },
    async markStill(flagId, n) {
      call('markStill');
      const flag = fake.flags.find((f) => f.id === flagId);
      if (flag !== undefined) flag.evidenceMask |= 1 << (n - 1);
    },
    async recording(sessionId) {
      call('recording');
      return fake.recordings.get(sessionId) ?? null;
    },
    async spokenInterventions(sessionId) {
      call('spokenInterventions');
      return fake.interventions
        .filter((i) => i.session_id === sessionId && i.outcome === 'spoken' && typeof i.spoken_at === 'string')
        .sort((a, b) => Date.parse(String(a.spoken_at)) - Date.parse(String(b.spoken_at)))
        .slice(0, 16)
        .map((i) => ({ flag8: String(i.flag8), ruleId: String(i.rule_id), spokenAt: String(i.spoken_at) }));
    },
    async recordIntervention({ flag, report }) {
      call('recordIntervention');
      if (erased(flag.sessionId)) return 'erased';
      let row = fake.interventions.find((i) => i.session_id === flag.sessionId && i.flag8 === flag.flag8);
      if (row === undefined) {
        row = { session_id: flag.sessionId, flag_id: flag.id, flag8: flag.flag8, rule_id: flag.ruleId, outcome: null };
        fake.interventions.push(row);
      } else if (row.outcome != null) {
        return 'duplicate';
      }
      Object.assign(row, {
        outcome: report.outcome,
        line_turn_index: report.lineTurnIndex,
        reply_turn_indexes: [...report.replyTurnIndexes],
        asked_at: report.askedAt,
        spoken_at: report.spokenAt,
        neutral_answer_used: report.neutralAnswerUsed,
      });
      return 'ok';
    },
    async recordAfterCheck({ flag, check }) {
      call('recordAfterCheck');
      if (erased(flag.sessionId)) return 'erased';
      let row = fake.interventions.find((i) => i.session_id === flag.sessionId && i.flag8 === flag.flag8);
      if (row === undefined) {
        row = { session_id: flag.sessionId, flag_id: flag.id, flag8: flag.flag8, rule_id: flag.ruleId, outcome: null };
        fake.interventions.push(row);
      } else if (row.after_check != null) {
        return 'duplicate';
      }
      Object.assign(row, { after_check: check.afterCheck, liveness_response: check.livenessResponse });
      return 'ok';
    },
    async flagById(flagId) {
      call('flagById');
      const flag = fake.flags.find((f) => f.id === flagId);
      return flag === undefined ? null : freeze(flag);
    },
    async recordBot(input) {
      call('recordBot');
      if (input.watchVideo && !input.watchStream) throw new Error('chk_r1_integrity_bots_video');
      if (fake.bots.has(input.recallBotId)) return;
      fake.bots.set(input.recallBotId, {
        recallBotId: input.recallBotId,
        bookingId: input.bookingId,
        watchStream: input.watchStream,
        watchVideo: input.watchVideo,
        prewake: 'none',
        prewakeReason: null,
        prewakeRuns: 0,
        prewakeAt: null,
      });
    },
    async bot(recallBotId) {
      call('bot');
      const bot = fake.bots.get(recallBotId);
      return bot === undefined ? null : Object.freeze({ ...bot });
    },
    async streamingBots(recallBotIds) {
      call('streamingBots');
      return [...fake.bots.values()].filter((bot) => bot.watchStream && recallBotIds.includes(bot.recallBotId)).map((bot) => bot.recallBotId);
    },
    async markPrewake(input) {
      call('markPrewake');
      const bot = fake.bots.get(input.recallBotId);
      if (bot === undefined) return 'not_found';
      if (!bot.watchStream) return 'no_stream';
      if (bot.prewake === 'ok') return 'kept';
      if (input.status === 'running') {
        Object.assign(bot, { prewake: 'running', prewakeReason: null, prewakeRuns: Math.min(bot.prewakeRuns + 1, 100), prewakeAt: input.nowIso });
      } else {
        Object.assign(bot, { prewake: input.status, prewakeReason: input.reason, prewakeAt: input.nowIso });
      }
      return 'ok';
    },
    async upsertHealth(input) {
      call('upsertHealth');
      if (erased(input.sessionId)) return 'erased';
      const current = fake.bindings.get(input.bookingId);
      if (current === undefined || input.epoch > current.epoch) return 'stale_epoch';
      const key = `${input.bookingId}:${input.epoch}`;
      const row = fake.health.get(key) ?? { status: 'bound', reports: 0 };
      // 0176 (contracts 1.6 R30): the row keeps the maximum loop_lag_max_ms.
      const { loop_lag_max_ms: lag, ...fields } = input.fields;
      Object.assign(row, fields, { reports: (row.reports as number) + 1, session_id: input.sessionId });
      if (typeof lag === 'number' && (typeof row.loop_lag_max_ms !== 'number' || row.loop_lag_max_ms < lag)) row.loop_lag_max_ms = lag;
      fake.health.set(key, row);
      return 'ok';
    },
  };
  (fake as { store: R1IntegrityStore }).store = store;
  return fake;
}

/** A Meet booking in a call, with its attempt bound. */
export function liveBooking(overrides: Partial<R1IntegrityBooking> = {}): R1IntegrityBooking {
  return Object.freeze({
    id: '7d000000-0000-4000-8000-000000000001',
    status: 'in_call',
    recallBotId: '7d000000-0000-4000-8000-000000000002',
    sessionId: '7d000000-0000-4000-8000-000000000003',
    roundId: '7d000000-0000-4000-8000-000000000004',
    staffTrial: false,
    videoSource: 'candidate',
    startAt: '2026-12-14T10:30:00.000Z',
    endAt: '2026-12-14T11:15:00.000Z',
    objectiveProfile: 'r1_dex_sales',
    ...overrides,
  });
}
