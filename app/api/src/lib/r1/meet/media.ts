/**
 * Microphone and camera required in a Meet R1 interview (2026-12-04, dark behind
 * `R1_MEET_MEDIA_REQUIRED`, media-config.ts): the API side.
 *
 * WHAT IT DOES. With the switch at `observe` or `on`, a new Recall bot subscribes to the four
 * participant media events (recall-bot.ts) and the real-time receiver admits them (recall-event.ts)
 * as ordinary `recall_event` jobs. For each event this module:
 *  1. finds the booking whose CURRENT bot sent it (never a stray or unknown bot);
 *  2. decides whether the event is about THE CANDIDATE: never the bot's own participant, and only
 *     when the candidate can be told apart: the one human in the call, else the one human in it who
 *     is not the Meet host (HR who stayed in the call is usually the host); with two or more people
 *     and no single non-host the event is ignored (`media_not_candidate`). A media event of a
 *     participant whose join has not arrived yet (Recall's deliveries are not ordered) waits 5 s, at
 *     most 3 times;
 *  3. writes one closed log line, `r1_meet_media_event` with `error_type` mic_on | mic_off |
 *     cam_on | cam_off: no name, no id, no time;
 *  4. when the booking is `in_call` with a session, pushes the candidate's state into that
 *     session's LiveKit room (below). Before that (no room yet) the event is only noted: the arm's
 *     `media_sync` job pushes the state once the bridge page is in the room.
 *
 * THE PUSH. Two participant attributes on the Meet bridge participant (`meet-<first 8 hex of the
 * session id>`, the identity the voice worker links), one per kind: `r1_meet_mic` and `r1_meet_cam`,
 * each `on:<ms>` or `off:<ms>`, where `<ms>` is Recall's event time (`data.data.timestamp.absolute`)
 * in epoch milliseconds, or `unknown:<the candidate's join ms>` for a kind with no event of the current
 * candidate once the call has delivered any media event at all (a rejoin is a new participant id, so
 * the old id's state must not carry over). The values are computed from ALL the durable media events of this bot (the
 * `recall_event` job rows) for the current candidate, newest event time per kind, so a stale or
 * out-of-order delivery can never win: whichever job writes, it writes the newest state the database
 * holds. LiveKit's UpdateParticipant sets only the keys it is given (no read-modify-write), and after
 * each write the rows are read again; if a newer event landed meanwhile the state is written again
 * (at most 3 passes). The worker keeps the newest time per kind it has ever seen as well.
 *
 * FAILURES. A room or bridge participant that does not exist (yet) is `no_bridge`: the event job
 * ends (`media_no_bridge`), the arm's `media_sync` covers it. Any other LiveKit or database failure
 * throws a closed `R1MeetJobError`, so the queue retries the job within its bound (5 attempts for a
 * `recall_event`, 10 for a `media_sync`) and then dead-letters it. Nothing here ever writes the
 * booking, the attempt, the session or the bot.
 *
 * `media_sync` (one per bot generation and arm, queued next to that arm's bridge check while the
 * switch is on): waits (8 s deferrals, within the shared deferral bound of 30 in an hour) until the
 * booking is `in_call` with this arm's claimed ticket and a session, then pushes as above. A newer
 * arm, another bot generation or a booking that no longer holds a bot ends it.
 *
 * LOGS: closed words only. Never a name, an id, a ticket, a time or a URL.
 */

import {
  R1MeetJobError,
  canDeferR1MeetJob,
  parseMediaSyncJob,
  r1MeetDefer,
  r1MeetIgnored,
  r1MeetJobs,
  r1MeetProcessed,
  type R1MeetJobMeta,
  type R1MeetJobResult,
  type R1MeetMediaSyncJob,
  type R1MeetRecallEventJob,
  type R1MeetRecallMediaEvent,
} from './jobs.js';
import { R1_MEET_MEDIA_SWITCH_INVALID, r1MeetMediaSwitch } from './media-config.js';
import type { R1MeetFlowDeps, R1MeetJobDefinition } from './recall-actions.js';
import { R1_MEET_DISPATCHED_STATUSES, type R1MeetBooking, type R1MeetParticipantEventRow } from './runtime-store.js';

// ── Contract ────────────────────────────────────────────────────────────────

/**
 * The attempt outcome the voice worker settles when the interviewer ended the interview because the
 * candidate's camera or microphone stayed off for five minutes (r1_settle_attempt, 0159: counted
 * exactly as `candidate_left`). The `attempt_ended` job reads it and ends the call for good.
 */
export const R1_MEET_MEDIA_OFF_OUTCOME = 'media_off';

/**
 * Lexy's two goodbye lines when the camera or microphone stayed off for five minutes, word for word
 * as the voice worker says them (`r1_meet_media.py` END_LINES; a parity test pins them). The worker
 * writes each spoken line to `transcript_turns` (speaker `bot`) during the call, before and apart from
 * its one best-effort outcome post. So when that post is lost, `attempt_ended` still knows from the
 * durable transcript that she ended the interview for this reason (R1/Meet data only; nothing the
 * phone flow reads or writes). Frozen.
 */
export const R1_MEET_MEDIA_END_LINES: readonly string[] = Object.freeze([
  'Since your camera has not been turned on, we cannot take this interview forward, so I am ending the call here. Good luck.',
  'Since your microphone has not been turned on, we cannot take this interview forward, so I am ending the call here. Good luck.',
]);

/** The closed log line of one media event of the candidate (`error_type` = `<kind>_<on|off>`). */
export const R1_MEET_MEDIA_EVENT_LOG = 'r1_meet_media_event';

/** The two participant attributes on the bridge participant. The worker reads the same names. */
export const R1_MEET_MEDIA_ATTRIBUTES = Object.freeze({ mic: 'r1_meet_mic', cam: 'r1_meet_cam' } as const);

export type R1MeetMediaKind = keyof typeof R1_MEET_MEDIA_ATTRIBUTES;

/** A media event of a participant whose join has not arrived yet waits this long, at most this often. */
export const R1_MEET_MEDIA_JOIN_WAIT_SEC = 5;
export const R1_MEET_MEDIA_JOIN_WAIT_MAX = 3;
/** A `media_sync` re-checks this often while the bridge page is not in the room yet. */
export const R1_MEET_MEDIA_SYNC_DEFER_SEC = 8;
/** The first `media_sync` of an arm runs this long after it. */
export const R1_MEET_MEDIA_SYNC_DELAY_SEC = 5;
/** Write, read again, write again: at most this many writes per push. */
export const R1_MEET_MEDIA_PUSH_PASSES = 3;

/** One durable media event of a bot's call (the `recall_event` job rows). No name exists in them. */
export interface R1MeetMediaEventRow {
  readonly kind: R1MeetMediaKind;
  readonly on: boolean;
  readonly participantId: number | null;
  readonly occurredAt: string | null;
}

export type R1MeetMediaPushAnswer = 'ok' | 'no_bridge';

/** The ports of the media lane (media-ports.ts in production; fakes in tests). */
export interface R1MeetMediaDeps {
  /** Every media event of this bot, newest delivery first. Throws `r1_meet_db_error`. */
  events(recallBotId: string): Promise<readonly R1MeetMediaEventRow[]>;
  /**
   * Set `attributes` on the session room's bridge participant. `no_bridge` when the room or the
   * participant does not exist; any other failure throws a closed `R1MeetJobError`.
   */
  push(sessionId: string, attributes: Readonly<Record<string, string>>): Promise<R1MeetMediaPushAnswer>;
  /**
   * Whether the session's transcript holds one of `R1_MEET_MEDIA_END_LINES` said by the bot: the
   * interviewer ended it for a camera or microphone left off. Throws `r1_meet_db_error`.
   */
  mediaEndSpoken(sessionId: string): Promise<boolean>;
}

// ── Pure ────────────────────────────────────────────────────────────────────

const MEDIA_EVENT_KINDS: Readonly<Record<R1MeetRecallMediaEvent, { kind: R1MeetMediaKind; on: boolean }>> =
  Object.freeze({
    'participant_events.microphone_on': { kind: 'mic', on: true },
    'participant_events.microphone_off': { kind: 'mic', on: false },
    'participant_events.webcam_on': { kind: 'cam', on: true },
    'participant_events.webcam_off': { kind: 'cam', on: false },
  });

/** The kind and state of a media event type, or null for any other event type. */
export function r1MeetMediaEventOf(eventType: unknown): { readonly kind: R1MeetMediaKind; readonly on: boolean } | null {
  return typeof eventType === 'string' && Object.prototype.hasOwnProperty.call(MEDIA_EVENT_KINDS, eventType)
    ? MEDIA_EVENT_KINDS[eventType as R1MeetRecallMediaEvent]
    : null;
}

/** True for the four media event types. */
export function isR1MeetMediaEvent(eventType: unknown): eventType is R1MeetRecallMediaEvent {
  return r1MeetMediaEventOf(eventType) !== null;
}

/**
 * The candidate's participant id, from the call's join and leave rows, or null when it cannot be
 * told: the people present (more joins than leaves, a known id, not the bot's own participant); one
 * of them is the candidate; with more, the one whose latest join does not say `is_host: true`, when
 * exactly one such person is present; otherwise null.
 */
export function r1MeetMediaCandidate(
  events: readonly Pick<R1MeetParticipantEventRow, 'type' | 'participantId' | 'isHost'>[],
  botParticipantId: number | null,
): number | null {
  const net = new Map<number, number>();
  const host = new Map<number, boolean>();
  // Rows come newest first: the first join seen of an id is its latest.
  for (const event of events) {
    const id = event.participantId;
    if (id === null || id === botParticipantId) continue;
    net.set(id, (net.get(id) ?? 0) + (event.type === 'join' ? 1 : -1));
    if (event.type === 'join' && !host.has(id)) host.set(id, event.isHost === true);
  }
  const present = [...net.entries()].filter(([, count]) => count > 0).map(([id]) => id);
  if (present.length === 1) return present[0]!;
  if (present.length === 0) return null;
  const guests = present.filter((id) => host.get(id) !== true);
  return guests.length === 1 ? guests[0]! : null;
}

/** Whether `participantId` has a join with no later leave in the rows (it is in the call). */
function isPresent(events: readonly Pick<R1MeetParticipantEventRow, 'type' | 'participantId'>[], participantId: number): boolean {
  let net = 0;
  for (const event of events) if (event.participantId === participantId) net += event.type === 'join' ? 1 : -1;
  return net > 0;
}

export interface R1MeetMediaKindState {
  readonly on: boolean;
  readonly atMs: number;
}
export type R1MeetMediaState = Partial<Readonly<Record<R1MeetMediaKind, R1MeetMediaKindState>>>;

/**
 * The newest state per kind of one participant: the event with the latest Recall time wins; at an
 * equal time the delivery that came last (rows are newest delivery first). Rows of other
 * participants, or with no readable time, are skipped.
 */
export function r1MeetNewestMediaState(rows: readonly R1MeetMediaEventRow[], participantId: number): R1MeetMediaState {
  const state: Partial<Record<R1MeetMediaKind, R1MeetMediaKindState>> = {};
  for (const row of rows) {
    if (row.participantId !== participantId || row.occurredAt === null) continue;
    const atMs = Date.parse(row.occurredAt);
    if (!Number.isSafeInteger(atMs) || atMs < 0) continue;
    const current = state[row.kind];
    if (current === undefined || atMs > current.atMs) state[row.kind] = { on: row.on, atMs };
  }
  return Object.freeze(state);
}

/**
 * The attribute values of a state: `{ r1_meet_mic: 'on:<ms>', ... }` for the kinds known. A kind with
 * no event of THIS candidate is `unknown:<the candidate's join ms>` (S1: a candidate who rejoins Meet
 * gets a new participant id, and the worker must not keep the old id's "on"), but only when
 * `unknownAtMs` is given: the caller gives it only once the call has delivered at least one media event
 * of anyone, so a Meet that sends none never tells the worker anything.
 */
export function r1MeetMediaAttributes(
  state: R1MeetMediaState,
  unknownAtMs: number | null = null,
): Readonly<Record<string, string>> {
  const attributes: Record<string, string> = {};
  for (const kind of ['mic', 'cam'] as const) {
    const value = state[kind];
    if (value !== undefined) attributes[R1_MEET_MEDIA_ATTRIBUTES[kind]] = `${value.on ? 'on' : 'off'}:${value.atMs}`;
    else if (unknownAtMs !== null) attributes[R1_MEET_MEDIA_ATTRIBUTES[kind]] = `unknown:${unknownAtMs}`;
  }
  return Object.freeze(attributes);
}

/** The latest join time of one participant (epoch ms), or null when none is readable. */
export function r1MeetCandidateJoinMs(
  events: readonly Pick<R1MeetParticipantEventRow, 'type' | 'participantId' | 'occurredAt'>[],
  participantId: number,
): number | null {
  let latest: number | null = null;
  for (const event of events) {
    if (event.type !== 'join' || event.participantId !== participantId || event.occurredAt === null) continue;
    const ms = Date.parse(event.occurredAt);
    if (Number.isSafeInteger(ms) && ms >= 0 && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

/** The attributes of the candidate from the bot's media rows (see `r1MeetMediaAttributes`). */
function attributesOf(
  rows: readonly R1MeetMediaEventRow[],
  candidateId: number,
  joinMs: number | null,
): Readonly<Record<string, string>> {
  return r1MeetMediaAttributes(r1MeetNewestMediaState(rows, candidateId), rows.length > 0 ? joinMs : null);
}

function sameAttributes(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

// ── Shared steps ────────────────────────────────────────────────────────────

const HOLDS_BOT: ReadonlySet<string> = new Set<string>(['bot_scheduled', ...R1_MEET_DISPATCHED_STATUSES]);

type Meta = Pick<R1MeetJobMeta, 'deferCount' | 'deferredAt'>;

function mediaPorts(deps: R1MeetFlowDeps): R1MeetMediaDeps {
  if (deps.media === undefined) throw new R1MeetJobError('r1_meet_media_unwired');
  return deps.media;
}

/** The switch, with its alert when malformed. */
function mediaMode(deps: R1MeetFlowDeps): 'off' | 'observe' | 'on' {
  const value = r1MeetMediaSwitch(deps.env ?? process.env);
  if (value.invalid) deps.log.error({ error_category: R1_MEET_MEDIA_SWITCH_INVALID });
  return value.mode;
}

/**
 * The bot's own participant id among a call's rows, or the job result of a Recall failure: the event
 * handler's own rule (`botParticipantOf`, D-S09-6), handed in by event-handler.ts so this module never
 * imports it (no import cycle with arm.ts).
 */
export type R1MeetOwnParticipant = (
  deps: R1MeetFlowDeps,
  recallBotId: string,
  events: readonly R1MeetParticipantEventRow[],
  meta: Meta,
) => Promise<{ readonly id: number | null } | { readonly result: R1MeetJobResult }>;

/** The call's join and leave rows and the bot's own participant id. */
async function callOf(
  deps: R1MeetFlowDeps,
  recallBotId: string,
  meta: Meta,
  own: R1MeetOwnParticipant,
): Promise<
  | { readonly events: readonly R1MeetParticipantEventRow[]; readonly botParticipantId: number | null }
  | { readonly result: R1MeetJobResult }
> {
  const events = await deps.store.participantEvents(recallBotId);
  const bot = await own(deps, recallBotId, events, meta);
  if ('result' in bot) return bot;
  return { events, botParticipantId: bot.id };
}

/** Push the candidate's newest state into the session room (see the header). */
export async function pushR1MeetMediaState(
  media: R1MeetMediaDeps,
  sessionId: string,
  recallBotId: string,
  candidateId: number,
  joinMs: number | null = null,
): Promise<R1MeetMediaPushAnswer | 'nothing_known'> {
  let attributes = attributesOf(await media.events(recallBotId), candidateId, joinMs);
  if (Object.keys(attributes).length === 0) return 'nothing_known';
  for (let pass = 0; pass < R1_MEET_MEDIA_PUSH_PASSES; pass += 1) {
    const answer = await media.push(sessionId, attributes);
    if (answer === 'no_bridge') return 'no_bridge';
    const again = attributesOf(await media.events(recallBotId), candidateId, joinMs);
    if (sameAttributes(again, attributes)) return 'ok';
    attributes = again;
  }
  return 'ok';
}

/**
 * Queue this arm's `media_sync` when the switch is `observe` or `on` (called next to each arm's
 * bridge check). Off: nothing, not even a read beyond the switch.
 */
export async function queueR1MeetMediaSync(
  deps: R1MeetFlowDeps,
  booking: Pick<R1MeetBooking, 'id' | 'version'>,
  arm: number,
): Promise<void> {
  if (mediaMode(deps) === 'off') return;
  await deps.enqueue(r1MeetJobs.mediaSync(booking.id, booking.version, arm), {
    scheduledAt: new Date(deps.now() + R1_MEET_MEDIA_SYNC_DELAY_SEC * 1000).toISOString(),
  });
}

// ── A media event (`recall_event`) ──────────────────────────────────────────

/**
 * One media event of a bot (see the header). Called by the `recall_event` handler for the four
 * media types only, before any of its own steps; it never moves, arms or ends a booking.
 */
export async function runR1MeetMediaEvent(
  deps: R1MeetFlowDeps,
  job: R1MeetRecallEventJob,
  meta: R1MeetJobMeta,
  own: R1MeetOwnParticipant,
): Promise<R1MeetJobResult> {
  const media = r1MeetMediaEventOf(job.eventType);
  if (media === null) throw new R1MeetJobError('r1_meet_media_not_media');
  // A bot created while the switch was on keeps sending after it is turned off: then nothing happens.
  if (mediaMode(deps) === 'off') return r1MeetIgnored('media_off');
  const ports = mediaPorts(deps);

  let booking: R1MeetBooking | null = job.bookingId === null ? null : await deps.store.getBooking(job.bookingId);
  booking ??= await deps.store.getBookingByBot(job.recallBotId);
  if (booking === null || booking.recallBotId !== job.recallBotId) return r1MeetIgnored('media_not_current');
  if (!HOLDS_BOT.has(booking.status)) return r1MeetIgnored('media_not_live');
  const participantId = job.participant?.id ?? null;
  if (participantId === null) return r1MeetIgnored('media_participant_unknown');

  const call = await callOf(deps, job.recallBotId, meta, own);
  if ('result' in call) return call.result;
  if (participantId === call.botParticipantId) return r1MeetIgnored('media_bot_participant');
  if (!isPresent(call.events, participantId)) {
    // Its join may simply not have arrived yet (Svix does not order deliveries).
    if (meta.deferCount < R1_MEET_MEDIA_JOIN_WAIT_MAX && canDeferR1MeetJob(meta, deps.now())) {
      return r1MeetDefer('media_join_pending', R1_MEET_MEDIA_JOIN_WAIT_SEC);
    }
    return r1MeetIgnored('media_not_candidate');
  }
  const candidateId = r1MeetMediaCandidate(call.events, call.botParticipantId);
  if (candidateId !== participantId) return r1MeetIgnored('media_not_candidate');

  // One line per event: a retried run (a push that threw) does not write it again.
  if (meta.attempts <= 1) {
    deps.log.info({ error_category: R1_MEET_MEDIA_EVENT_LOG, error_type: `${media.kind}_${media.on ? 'on' : 'off'}` });
  }
  if (booking.status !== 'in_call' || booking.sessionId === null) return r1MeetProcessed('media_noted');
  const pushed = await pushR1MeetMediaState(
    ports, booking.sessionId, job.recallBotId, candidateId, r1MeetCandidateJoinMs(call.events, candidateId),
  );
  return r1MeetProcessed(pushed === 'ok' ? 'media_pushed' : pushed === 'no_bridge' ? 'media_no_bridge' : 'media_noted');
}

// ── media_sync ──────────────────────────────────────────────────────────────

function waitForBridge(deps: R1MeetFlowDeps, meta: Meta): R1MeetJobResult {
  return canDeferR1MeetJob(meta, deps.now())
    ? r1MeetDefer('media_sync_waiting', R1_MEET_MEDIA_SYNC_DEFER_SEC)
    : r1MeetIgnored('media_sync_gave_up');
}

/**
 * `media_sync`: push the state into the room of the session this arm's page binds (see the header).
 * Built by event-handler.ts with its own-participant rule (`r1MeetMediaSyncDefinition` there).
 */
export function createR1MeetMediaSyncDefinition(own: R1MeetOwnParticipant): R1MeetJobDefinition<R1MeetMediaSyncJob> {
  return Object.freeze({
  kind: 'media_sync',
  parse: parseMediaSyncJob,
  async run(deps: R1MeetFlowDeps, job: R1MeetMediaSyncJob, meta: R1MeetJobMeta): Promise<R1MeetJobResult> {
    if (mediaMode(deps) === 'off') return r1MeetIgnored('media_off');
    const ports = mediaPorts(deps);
    const booking = await deps.store.getBooking(job.bookingId);
    if (booking === null) return r1MeetIgnored('booking_gone');
    if (booking.version !== job.version) return r1MeetIgnored('generation_changed');
    if (booking.ticketArms !== job.arm) return r1MeetIgnored('superseded');
    if (!HOLDS_BOT.has(booking.status) || booking.recallBotId === null) return r1MeetIgnored('booking_not_live');
    if (booking.status !== 'in_call' || booking.sessionId === null || booking.ticketClaimedAt === null) {
      return waitForBridge(deps, meta);
    }
    const call = await callOf(deps, booking.recallBotId, meta, own);
    if ('result' in call) return call.result;
    const candidateId = r1MeetMediaCandidate(call.events, call.botParticipantId);
    if (candidateId === null) return r1MeetProcessed('media_no_candidate');
    const pushed = await pushR1MeetMediaState(
      ports, booking.sessionId, booking.recallBotId, candidateId, r1MeetCandidateJoinMs(call.events, candidateId),
    );
    if (pushed === 'no_bridge') return waitForBridge(deps, meta);
    return r1MeetProcessed(pushed === 'ok' ? 'media_synced' : 'media_nothing_known');
  },
});
}
