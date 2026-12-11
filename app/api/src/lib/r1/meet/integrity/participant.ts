/**
 * `participant_joined`, made by the API from the durable join rows (M044 S02; design 2 and 5).
 *
 * Called by the `recall_event` handler (event-handler.ts) for a participant join or leave of a
 * booking's CURRENT bot, after its own step, and never able to change that step: it reads the switch
 * FIRST and returns at once, reading nothing, while the booking's effective mode is off; every
 * failure is caught here and logged as one closed alert `r1_integrity_participant_failed` (it never
 * throws, so the booking's own job is never retried or failed for integrity).
 *
 * A JOIN stores a `participant_joined` flag when, for a booking whose effective mode is not off:
 *  - the booking is `in_call` with its attempt bound (`session_id`), so the flag has an attempt to
 *    belong to (a join before the attempt binds, or after the call, is not flagged);
 *  - the rule is enabled in the settings;
 *  - the joiner is a person: not the bot's own participant (the handler's own rule);
 *  - a candidate is ESTABLISHED and present: the watcher's candidate map (the sticky identity truth,
 *    design 2) names a `candidate` for the current bot who has more joins than leaves, and it is not
 *    the joiner itself.
 * The flag records whether the joiner is the Meet host (`participant_role` host or other, and
 * `measured.is_host`). Its detection id is derived from (bot, participant, join time), so a re-run of
 * the same join never stores a second flag. Then Lexy's gate decides (ask.ts): a host never asks.
 *
 * A LEAVE ends that participant's open `participant_joined` flags (and pushes the clear when Lexy was
 * asked).
 */
import { createHash } from 'node:crypto';
import type { R1MeetParticipantEventRow } from '../runtime-store.js';
import {
  askR1Integrity,
  clearR1Integrity,
  type R1IntegrityLog,
  type R1IntegrityPush,
  type R1IntegrityRecheck,
} from './ask.js';
import {
  R1_INTEGRITY_RULESET_VERSION,
  R1_INTEGRITY_SETTINGS_INVALID,
  resolveR1IntegrityRules,
} from './rules.js';
import type { R1IntegrityStore } from './store.js';
import type { R1WatchFetch } from './watch-client.js';
import { R1_MEET_INTEGRITY_SWITCH_INVALID, r1IntegrityEffectiveMode, r1IntegritySwitch } from './switch.js';

export const R1_INTEGRITY_PARTICIPANT_FAILED = 'r1_integrity_participant_failed';

/** The integrity ports of the Meet flow (R1MeetFlowDeps.integrity). */
export interface R1IntegrityMeetDeps {
  readonly store: R1IntegrityStore;
  readonly push: R1IntegrityPush;
  /** M044 S03: test seam for the watcher client's fetch (prewake.ts); production passes nothing. */
  readonly watchFetch?: R1WatchFetch;
}

export interface R1IntegrityParticipantInput {
  readonly env: NodeJS.ProcessEnv;
  readonly log: R1IntegrityLog;
  readonly now: () => number;
  readonly integrity: R1IntegrityMeetDeps | undefined;
  /** M044 S03 (ruling R17): plans the delayed ask re-check of an open flag; absent = none. */
  readonly recheck?: R1IntegrityRecheck;
  readonly booking: {
    readonly id: string;
    readonly status: string;
    readonly sessionId: string | null;
    readonly roundId: string | null;
    readonly staffTrial: boolean;
    readonly recallBotId: string | null;
  };
  readonly event: {
    readonly type: 'join' | 'leave';
    readonly participantId: number | null;
    readonly isHost: boolean | null;
    readonly occurredAt: string | null;
  };
  /** The call's durable join and leave rows and the bot's own participant (the handler's rule). */
  readonly call: () => Promise<{
    readonly events: readonly Pick<R1MeetParticipantEventRow, 'type' | 'participantId'>[];
    readonly botParticipantId: number | null;
  }>;
}

/** A stable uuid-shaped id from a text (sha-256, version 5 and RFC variant bits set). */
export function r1IntegrityDerivedId(text: string): string {
  const hex = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function isPresent(events: readonly Pick<R1MeetParticipantEventRow, 'type' | 'participantId'>[], id: number): boolean {
  let net = 0;
  for (const event of events) if (event.participantId === id) net += event.type === 'join' ? 1 : -1;
  return net > 0;
}

/** True when the input's ISO time parses; else null is used. */
function instant(value: string | null): string | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** One join or leave of the current bot (see the header). Never throws. */
export async function runR1IntegrityParticipantEvent(input: R1IntegrityParticipantInput): Promise<void> {
  const setting = r1IntegritySwitch(input.env);
  if (setting.invalid) input.log.error({ error_category: R1_MEET_INTEGRITY_SWITCH_INVALID });
  const mode = r1IntegrityEffectiveMode(setting.setting, input.booking.staffTrial);
  if (mode === 'off') return;
  try {
    await participantEvent(input, mode);
  } catch (error) {
    const code = error instanceof Error && /^[a-z0-9_]{1,64}$/.test(error.message) ? error.message : 'unknown';
    input.log.error({ error_category: R1_INTEGRITY_PARTICIPANT_FAILED, error_type: code });
  }
}

async function participantEvent(input: R1IntegrityParticipantInput, mode: 'observe' | 'on'): Promise<void> {
  const { booking, event, integrity } = input;
  if (integrity === undefined) throw new Error('r1_integrity_unwired');
  const participantId = event.participantId;
  if (participantId === null || booking.sessionId === null || booking.roundId === null || booking.recallBotId === null) return;
  const nowMs = input.now();
  const nowIso = new Date(nowMs).toISOString();

  if (event.type === 'leave') {
    const open = await integrity.store.openFlags(booking.sessionId, 'participant_joined', participantId);
    for (const flag of open) {
      if (flag.origin !== 'live' || flag.epoch !== null) continue;
      const endedAt = instant(event.occurredAt) ?? nowIso;
      const end = Date.parse(endedAt) < Date.parse(flag.startedAt) ? flag.startedAt : endedAt;
      if (!(await integrity.store.endFlag(flag.id, end, null))) continue;
      const ended = (await integrity.store.flagByDetection(flag.detectionId)) ?? flag;
      await clearR1Integrity({ store: integrity.store, push: integrity.push, now: input.now, log: input.log }, { flag: ended, booking });
    }
    return;
  }

  // A join counts only during the interview itself (the booking in its call with the attempt bound).
  if (booking.status !== 'in_call') return;
  const resolved = resolveR1IntegrityRules(await integrity.store.storedRules());
  if (resolved.invalid !== 'none') input.log.error({ error_category: R1_INTEGRITY_SETTINGS_INVALID, error_type: resolved.invalid });
  const rule = resolved.rules.participant_joined;
  if (!rule.enabled) return;

  const call = await input.call();
  if (participantId === call.botParticipantId) return;
  const map = await integrity.store.candidateMap(booking.id, booking.recallBotId);
  const candidates = map.filter((row) => row.role === 'candidate').map((row) => row.participantId);
  if (candidates.includes(participantId)) return;
  if (!candidates.some((id) => isPresent(call.events, id))) return;

  const isHost = event.isHost === true;
  const startedAt = instant(event.occurredAt) ?? nowIso;
  const stored = await integrity.store.insertFlag({
    sessionId: booking.sessionId,
    roundId: booking.roundId,
    bookingId: booking.id,
    origin: 'live',
    detectionId: r1IntegrityDerivedId(
      `r1-integrity:participant_joined:${booking.recallBotId}:${participantId}:${instant(event.occurredAt) ?? 'unknown'}`,
    ),
    epoch: null,
    ruleId: 'participant_joined',
    ruleVersion: R1_INTEGRITY_RULESET_VERSION,
    engine: 'events',
    participantRole: isHost ? 'host' : 'other',
    participantId,
    mode,
    startedAt,
    endedAt: null,
    measured: { is_host: isHost },
    thresholds: {},
    vlmVerdict: null,
  });
  if (!('flag' in stored)) return;
  await askR1Integrity(
    {
      store: integrity.store,
      push: integrity.push,
      now: input.now,
      log: input.log,
      ...(input.recheck === undefined ? {} : { recheck: input.recheck }),
    },
    { flag: stored.flag, created: stored.status === 'created', booking, rule },
  );
}
