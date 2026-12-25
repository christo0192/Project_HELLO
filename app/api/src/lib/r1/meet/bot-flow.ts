/**
 * Creating a booking's Recall bot (M034 S06, dark): `ensureBot`, the daily bot cap, the
 * Idempotency-Key rotation and the attach with its compensation (D-S06-13..16).
 *
 * ORDER, each step only after the one before (D-S06-13):
 *   1. a FRESH read of the booking; only `pending` creates (anything else already has, or must not
 *      have, a bot). The Idempotency-Key comes from this read's `version` and `key_attempt`: the read
 *      follows the last RPC that changed them, so the key is never older than the generation (S02
 *      section 10: never a value read before the last RPC);
 *   2. the round is live (one read). Not live: `pending -> failed/round_expired`, no Recall call;
 *   3. the late limit `min(end_at, start_at + 15 min)`: past it a bot would join an interview that is
 *      over or nearly so: `failed/bot_create_failed` + alert, no Recall call;
 *   4. the daily bot cap (D-S06-16), counted by the IST day of `start_at`: the bookings OF THAT DAY,
 *      other than this one, that used a bot. At the cap: `rotate_key` (`retireR1MeetCreateKey`), then
 *      `pending -> blocked/bot_cap_reached` + alert `r1_meet_bot_cap_reached`, no Recall call
 *      (maintenance re-drives it when the count drops or the cap is raised). Two creates racing for the
 *      last slot can overshoot by one: the count is a read, not a lock (stated in the PR);
 *   5. the S01 builder's body. When its `join_at` is less than 5 s ahead the same body is sent WITHOUT
 *      it (D-S06-15: Recall reads an absent join_at as "join now"; a past one is undocumented);
 *   6. `createBot` under the booking's key, by its source (`r1MeetBookingIdempotencyKey`): an Ashby
 *      booking `r1-meet-<event>-v<version>-k<key_attempt>`, a public-page one (M035)
 *      `r1-meet-pb-<booking>-v<version>-k<key_attempt>`; everything else here is the same for both;
 *   7. `set_bot('attach')` with the same two counters, and what the bot records (`video_source`,
 *      0172): `candidate` only when Recall accepted the candidate body, `speaker` otherwise.
 *
 * WHOSE PICTURE (M044 S01, dark). With video on, `R1_MEET_VIDEO_SOURCE` (video-config.ts) picks the
 * body per booking: `speaker` (unset, the default) is today's body byte for byte; `staff` sends the
 * candidate body only for a booking an admin marked as a staff trial; `candidate` for every booking.
 * A candidate body Recall refuses for its BODY is sent again at once as today's exact body under its
 * own key `<key>-base`, with one alert `r1_meet_integrity_create_rejected`; only if that is refused
 * too does the existing no-video `<key>-nv` step follow. Each key is its own space, and a later run
 * that meets the same refusals (Recall replays a keyed answer for an hour) reaches the same keys in
 * the same order, so Recall answers the bot it already made: never two bots, and never no interview.
 *
 * FAILURES OF THE CREATE (KNOWLEDGE 2026-11-21: Recall caches a keyed 4xx/5xx answer for an hour):
 *  - `rotateIdempotencyKey` (and ONLY then): `set_bot('rotate_key')` FIRST, before any deferral or
 *    failure is decided, so the next try cannot be answered from the cache. `key_attempts_exhausted`
 *    (20) fails the booking `bot_create_failed` + alert;
 *  - network, timeout, 409 in progress, 429, 507, 502/503/504 keep the key: the create may have
 *    happened, and the same key is what returns that bot instead of making a second one;
 *  - then: retriable -> defer; 401/402/403 -> alert and defer (`r1MeetRecallFailure`); any other 4xx
 *    (a 400 body Recall refuses) -> `failed/bot_create_failed` + alert; anything else throws.
 *
 * ATTACH REFUSALS (D-S06-14). `ok` and `duplicate` continue. The bot exists at Recall whatever the
 * database says next, so a bot we made must never be left to join and bill: `version_conflict`,
 * `not_allowed`, `bot_conflict`, `in_past`, `round_not_live` and `not_found` enqueue a `bot_release`
 * of it BEFORE anything else is decided (`in_past` then fails the booking `in_past`, `round_not_live`
 * fails it `round_expired`). `bot_in_use` (the bot belongs to another booking) alerts and is never
 * released: releasing it would end someone else's interview. Every S06 path that moves a booking out
 * of `pending` without a new generation (the cap here, `unschedule` in schedule-handler.ts) retires
 * the key first, so a released orphan can never come back from Recall's cache (S06-R2).
 *
 * A crash anywhere replays safely: before the create, nothing happened; between the create and the
 * attach, the same key returns the same bot from Recall's cache (one bot, not two); after the attach,
 * the booking is no longer `pending` and the re-run does nothing.
 *
 * THE INTEGRITY WATCHER (M044 S03, dark). When `R1_MEET_INTEGRITY` makes the booking's mode other
 * than off AND `R1_WATCH_URL` is a valid base (integrity/watch-client.ts), the body also streams the
 * call to the watcher (recall-bot.ts `integrity`: separate raw audio, the candidate's live H.264 with
 * the candidate source, and the watcher's websocket). An unset or malformed `R1_WATCH_URL` leaves the
 * body without it, with one closed alert `r1_watch_url_invalid` (`error_type` unset or invalid); with
 * the mode off nothing of it is read. A body Recall refuses for its BODY takes the same path as a
 * refused candidate body: today's exact body once under `<key>-base` with the one alert
 * `r1_meet_integrity_create_rejected`, then (video on only) the existing `<key>-nv`. Whenever
 * integrity was asked for, what the made bot streams is recorded truthfully BEFORE the attach
 * (`r1_integrity_bots`, 0175: streams or not, with live video or not), keyed by the bot, so a crash
 * in between replays to the same row. The row says what the ACCEPTED body contained, read from Recall's
 * answer (the bot's own recording config), so a create replayed after the switch changed still records
 * the cached bot's stream (M044 A5). A streaming bot then gets its pre-wake job
 * (integrity/prewake.ts) about four minutes before it joins; a failure to queue it is one alert and
 * never fails the create (the booking going live queues it again).
 *
 * The bot size (`R1_MEET_RECALL_VARIANT`, 2026-12-18): unset = web_4_core and every request exactly as
 * before. Another size that Recall refuses for its body is sent once more at web_4_core under
 * `<key>-v4` (`<key>-base-v4`, `<key>-nv-v4` for the fallback bodies) with one closed alert
 * `r1_meet_recall_variant_refused`, and every later body of the run is web_4_core: at once when the
 * refusal names `variant`, otherwise only for the last body the fallbacks above would send. At most
 * one extra create per run; never on a 5xx, 429, timeout or a refusal of the key, credit or WAF.
 *
 * THE CALL TIMER (no time pressure, rulings R2.5). When the flow has the `structuredRound` port (the lane
 * wires it) and the booking's round will run as a structured Lexy interview at this moment (the port
 * mirrors the start's own decision, `lib/r1/structured/resolve.ts`), every body of the run carries
 * `in_call_recording_timeout` 5400 instead of 2700. Without the port, or for any other round, the body
 * is today's byte for byte. A bot created before a bot was attached to its job keeps 2700: nothing here
 * updates or re-creates a scheduled bot. A failed read of the port never fails or delays the create: one
 * alert `r1_meet_structured_round_unread` (closed words only) and the longer timer.
 */

import type { RecallCreateBotRequest } from '../../../integrations/recall/types.js';
import { isRecallError } from '../../../integrations/recall/errors.js';
import type { RecallBot } from '../../../integrations/recall/types.js';
import { armR1MeetCreateTicket, deriveR1MeetCreateTicket } from './arm.js';
import {
  R1MeetJobError,
  R1_MEET_DB_ERROR,
  R1_MEET_RPC_UNEXPECTED,
  r1MeetIgnored,
  r1MeetJobs,
  r1MeetProcessed,
  type R1MeetJobMeta,
  type R1MeetJobResult,
} from './jobs.js';
import { getR1MeetProfile } from './profiles.js';
import {
  R1_MEET_ALERTS,
  r1MeetRecallFailure,
  r1MeetRecallRejected,
  type R1MeetFlowDeps,
} from './recall-actions.js';
import {
  buildR1MeetCreateBotRequest,
  r1MeetBookingIdempotencyKey,
  R1_MEET_RECALL_VARIANT,
  R1_MEET_RECALL_VARIANT_INVALID,
  r1MeetRecallVariantSwitch,
} from './recall-bot.js';
import {
  R1_MEET_SCREENSHARE_LAYOUT_INVALID,
  R1_MEET_VIDEO_SOURCE_INVALID,
  R1_MEET_VIDEO_SWITCH_INVALID,
  r1MeetEffectiveVideoSource,
  r1MeetScreenshareLayoutSwitch,
  r1MeetVideoSourceSwitch,
  r1MeetVideoSwitch,
  type R1MeetScreenshareLayout,
  type R1MeetVideoSource,
} from './video-config.js';
import {
  r1MeetIstDay,
  type R1MeetBooking,
  type R1MeetTransitionAnswer,
} from './runtime-store.js';
import { r1MeetBridgePageUrl, type MintedR1MeetTicket } from './ticket.js';
import { R1_MEET_MEDIA_SWITCH_INVALID, r1MeetMediaSwitch } from './media-config.js';
import {
  R1_MEET_TILE_SWITCH_INVALID,
  R1_MEET_TILE_TUNING_INVALID,
  r1MeetTileSwitch,
  r1MeetTileTuning,
} from './tile-config.js';
import { R1_MEET_INTEGRITY_SWITCH_INVALID, r1IntegrityEffectiveMode, r1IntegritySwitch } from './integrity/switch.js';
import { R1_WATCH_URL_INVALID, parseR1WatchUrl } from './integrity/watch-client.js';
import { queueR1IntegrityPrewake } from './integrity/prewake.js';
import type { R1IntegrityStore } from './integrity/store.js';

/** No bot is created once the slot is this far in (or the slot has ended, whichever is first). */
export const R1_MEET_LATE_CREATE_LIMIT_MS = 15 * 60 * 1000;
/** A `join_at` closer than this is dropped from the body: the bot joins at once. */
export const R1_MEET_MIN_JOIN_AT_LEAD_MS = 5_000;

const toIso = (ms: number): string => new Date(ms).toISOString();

/** The same body without `join_at`, for a bot that must join now. */
function joinNow(body: RecallCreateBotRequest): RecallCreateBotRequest {
  const { join_at: _joinAt, ...rest } = body;
  return rest;
}

/** A transition someone else won, or a booking that disappeared: the other writer decided. */
function settledElsewhere(answer: Exclude<R1MeetTransitionAnswer, { status: 'ok' }>): R1MeetJobResult {
  if (answer.status === 'status_conflict') return r1MeetIgnored('status_conflict');
  if (answer.status === 'not_found') return r1MeetIgnored('booking_gone');
  // invalid_transition / invalid_request: this code asked for a move 0142 does not have.
  throw new R1MeetJobError(R1_MEET_RPC_UNEXPECTED);
}

/** `pending -> failed/<reason>`. */
async function failPending(
  deps: R1MeetFlowDeps,
  booking: R1MeetBooking,
  reason: 'round_expired' | 'bot_create_failed' | 'in_past',
): Promise<R1MeetJobResult> {
  const answer = await deps.store.transition({
    bookingId: booking.id,
    from: 'pending',
    to: 'failed',
    reason,
    nowIso: toIso(deps.now()),
  });
  return answer.status === 'ok' ? r1MeetProcessed(reason) : settledElsewhere(answer);
}

/**
 * Retire a `pending` booking's Idempotency-Key BEFORE the booking leaves `pending` with its counters
 * unchanged (a schedule update blocks it, or the daily cap does): PR #444 review S06-R2. A create of
 * another run may be in flight under that key; its attach is then refused and its bot released. Had
 * the key stayed, a booking that came back to `pending` within the hour (the same slot keeps both
 * counters) would be answered from Recall's cache with that DELETED bot, attach it, and never get a
 * call. `rotated` = the move may go on; `moved` = the booking changed meanwhile (re-read it);
 * `exhausted` = 20 key attempts are spent (the caller fails the booking `bot_create_failed`).
 */
export async function retireR1MeetCreateKey(
  deps: Pick<R1MeetFlowDeps, 'store' | 'now'>,
  booking: Pick<R1MeetBooking, 'id' | 'version' | 'keyAttempt'>,
): Promise<'rotated' | 'moved' | 'exhausted'> {
  const answer = await deps.store.setBot({
    bookingId: booking.id,
    action: 'rotate_key',
    expectedVersion: booking.version,
    expectedKeyAttempt: booking.keyAttempt,
    nowIso: toIso(deps.now()),
  });
  switch (answer.status) {
    case 'ok':
      return 'rotated';
    case 'key_attempts_exhausted':
      return 'exhausted';
    case 'version_conflict':
    case 'not_allowed':
    case 'not_found':
      return 'moved';
    default:
      throw new R1MeetJobError(R1_MEET_RPC_UNEXPECTED);
  }
}

/** Is the cap reached for the IST day of this booking's slot? A count the store cannot give fails closed. */
export async function r1MeetCapReached(
  deps: Pick<R1MeetFlowDeps, 'store' | 'config'>,
  booking: Pick<R1MeetBooking, 'id' | 'startAt'>,
): Promise<boolean> {
  const day = r1MeetIstDay(booking.startAt);
  if (day === null) throw new R1MeetJobError(R1_MEET_DB_ERROR);
  const used = await deps.store.countBotsInDay({ from: day.from, to: day.to, excludeId: booking.id });
  return used >= deps.config.dailyBotCap;
}

/**
 * Create and attach the bot of a `pending` booking (see the header). Safe to call twice at once:
 * both creates share one key, so Recall makes one bot, and the second attach answers `duplicate`.
 */
export async function ensureBot(
  deps: R1MeetFlowDeps,
  bookingId: string,
  meta: Pick<R1MeetJobMeta, 'deferCount' | 'deferredAt'>,
): Promise<R1MeetJobResult> {
  const booking = await deps.store.getBooking(bookingId);
  if (booking === null) return r1MeetIgnored('booking_gone');
  if (booking.status !== 'pending') return r1MeetIgnored('not_pending');

  if (booking.roundId === null || !(await deps.store.roundLive(booking.roundId, deps.now()))) {
    return failPending(deps, booking, 'round_expired');
  }

  const nowMs = deps.now();
  const startMs = Date.parse(booking.startAt);
  const lateLimitMs = Math.min(Date.parse(booking.endAt), startMs + R1_MEET_LATE_CREATE_LIMIT_MS);
  if (nowMs >= lateLimitMs) {
    deps.log.error({ error_category: R1_MEET_ALERTS.botCreateFailed, error_type: 'too_late' });
    return failPending(deps, booking, 'bot_create_failed');
  }

  if (await r1MeetCapReached(deps, booking)) {
    // A concurrent run may have created under this key: retire it before the booking leaves pending.
    const retired = await retireR1MeetCreateKey(deps, booking);
    if (retired === 'moved') return r1MeetIgnored('status_conflict');
    if (retired === 'exhausted') {
      deps.log.error({ error_category: R1_MEET_ALERTS.botCreateFailed, error_type: 'key_attempts_exhausted' });
      return failPending(deps, booking, 'bot_create_failed');
    }
    const answer = await deps.store.transition({
      bookingId: booking.id,
      from: 'pending',
      to: 'blocked',
      reason: 'bot_cap_reached',
      nowIso: toIso(deps.now()),
    });
    if (answer.status !== 'ok') return settledElsewhere(answer);
    deps.log.error({ error_category: R1_MEET_ALERTS.botCapReached });
    return r1MeetProcessed('bot_cap_reached');
  }

  const profile = getR1MeetProfile(booking.objectiveProfile);
  if (profile === null) {
    deps.log.error({ error_category: R1_MEET_ALERTS.profileUnknown });
    throw new R1MeetJobError(R1_MEET_ALERTS.profileUnknown);
  }

  // At-create mode: the page goes into the body, with the ticket derived from this generation.
  let createTicket: MintedR1MeetTicket | null = null;
  let outputMediaUrl: string | null = null;
  if (deps.config.armAtCreate) {
    createTicket = deriveR1MeetCreateTicket(deps, booking, profile.botJoinLeadSec, nowMs);
    // The camera tile switch (tile-config.ts), read only when a page goes into the body.
    const tileSwitch = r1MeetTileSwitch(deps.env ?? process.env);
    if (tileSwitch.invalid) deps.log.error({ error_category: R1_MEET_TILE_SWITCH_INVALID });
    // The glow tile governor's tuning (tile-config.ts), read with it; the defaults add nothing.
    const tileTuning = r1MeetTileTuning(deps.env ?? process.env);
    if (tileTuning.invalid) deps.log.error({ error_category: R1_MEET_TILE_TUNING_INVALID });
    outputMediaUrl = createTicket === null
      ? null
      : r1MeetBridgePageUrl(deps.config.bridgePageUrl, createTicket.ticket, tileSwitch.tile, tileTuning);
    if (outputMediaUrl === null) createTicket = null;
  }

  // The Meet video kill switch, read now: a bot is created with or without video for good.
  const videoSwitch = r1MeetVideoSwitch(deps.env ?? process.env);
  if (videoSwitch.invalid) deps.log.error({ error_category: R1_MEET_VIDEO_SWITCH_INVALID });
  // Whose picture the video shows (M044 S01), read with the video switch and only while video is on:
  // without video there is no picture to choose. Speaker (the default) adds nothing to the settings.
  let videoSource: R1MeetVideoSource = 'speaker';
  let screenshareLayout: R1MeetScreenshareLayout = 'beside';
  if (videoSwitch.enabled) {
    const sourceSwitch = r1MeetVideoSourceSwitch(deps.env ?? process.env);
    if (sourceSwitch.invalid) deps.log.error({ error_category: R1_MEET_VIDEO_SOURCE_INVALID });
    videoSource = r1MeetEffectiveVideoSource(sourceSwitch.setting, booking.staffTrial);
    if (videoSource === 'candidate') {
      const layoutSwitch = r1MeetScreenshareLayoutSwitch(deps.env ?? process.env);
      if (layoutSwitch.invalid) deps.log.error({ error_category: R1_MEET_SCREENSHARE_LAYOUT_INVALID });
      screenshareLayout = layoutSwitch.layout;
    }
  }
  // Microphone and camera required (media-config.ts), read now: only a bot created with the media
  // events subscribed ever sends them. Off = the body that shipped before the switch.
  const mediaSwitch = r1MeetMediaSwitch(deps.env ?? process.env);
  if (mediaSwitch.invalid) deps.log.error({ error_category: R1_MEET_MEDIA_SWITCH_INVALID });
  // The integrity watcher (M044 S03, see the header), read now: a bot streams to it or not for good.
  const watch = integrityPlan(deps, booking);
  // The bot machine size (recall-bot.ts), read now: unset or malformed = web_4_core, as before.
  const variantSwitch = r1MeetRecallVariantSwitch(deps.env ?? process.env);
  if (variantSwitch.invalid) deps.log.error({ error_category: R1_MEET_RECALL_VARIANT_INVALID });
  // The size every body of this run is built with: the switch's, until Recall refuses a body of another
  // size (sendSized below); from then on web_4_core, today's size, for the rest of this run's creates.
  let sizeVariant = variantSwitch.variant;
  // No time pressure (rulings R2.5): a round that will run as a structured Lexy interview gets the
  // 90-minute call timer; every other bot keeps today's body exactly. Read now, for good: a bot already
  // created keeps its timer.
  let structuredInterview = false;
  if (deps.structuredRound !== undefined && booking.roundId !== null) {
    try {
      structuredInterview = await deps.structuredRound({ roundId: booking.roundId, applicationId: booking.applicationId });
    } catch {
      // A failed read never fails or delays the create. The fallback is the LONGER timer: 5400 s never
      // cuts a structured interview short, while for a role-play call it only lets an unsettled call's
      // bot stay longer (the attempt-end job still makes the bot leave when the attempt ends).
      deps.log.error({ error_category: R1_MEET_STRUCTURED_ROUND_UNREAD });
      structuredInterview = true;
    }
  }
  const build =(meetVideo: boolean, source: R1MeetVideoSource, integrity: IntegrityPlan | null = null) => buildR1MeetCreateBotRequest(
    profile.id,
    { bookingId: booking.id, meetingUrl: booking.meetUrl, slotStart: booking.startAt },
    {
      realtimeWebhookUrl: deps.config.recallRealtimeWebhookUrl,
      botNameOverride: deps.config.botNameOverride,
      googleLoginGroupId: deps.config.recall.googleLoginGroupId,
      outputMediaUrl,
      meetVideo,
      ...(mediaSwitch.mode === 'off' ? {} : { mediaEvents: true }),
      ...(meetVideo && source === 'candidate' ? { videoSource: 'candidate' as const, screenshareLayout } : {}),
      ...(integrity === null ? {} : { integrity: { wssBase: integrity.wssBase } }),
      variant: sizeVariant,
      ...(structuredInterview ? { structuredInterview: true } : {}),
    },
  );
  /** The body to send: built, then without `join_at` when the bot must join now. */
  const bodyOf = (meetVideo: boolean, source: R1MeetVideoSource): RecallCreateBotRequest => {
    const result = build(meetVideo, source);
    // A booking 0142 accepted cannot fail the builder; the configuration can (and would for all).
    if (!result.ok) throw new R1MeetJobError('r1_meet_bot_body_invalid');
    return Date.parse(result.joinAt) - nowMs >= R1_MEET_MIN_JOIN_AT_LEAD_MS ? result.body : joinNow(result.body);
  };
  const built = build(videoSwitch.enabled, videoSource, watch);
  if (!built.ok) {
    deps.log.error({ error_category: R1_MEET_ALERTS.botCreateFailed, error_type: built.reason });
    throw new R1MeetJobError('r1_meet_bot_body_invalid');
  }
  const body = Date.parse(built.joinAt) - nowMs >= R1_MEET_MIN_JOIN_AT_LEAD_MS ? built.body : joinNow(built.body);
  const idempotencyKey = r1MeetBookingIdempotencyKey(booking);
  /**
   * Send one create body; when Recall refuses it for its body while its size is not web_4_core
   * (`R1_MEET_RECALL_VARIANT`, for example web_gpu not enabled on the account), send the same body
   * ONCE more at web_4_core under `<key>-v4`, with one alert, and keep web_4_core for every later body
   * of this run. Immediately when the refusal names the `variant` field; otherwise only for the LAST
   * body the existing fallbacks would send (`last`), so a refusal about something else first takes
   * today's fallbacks at the chosen size. With the size unset (web_4_core) this is exactly
   * `createBot(first, key)`: no extra create, today's order. A 5xx, 429, timeout or any other answer
   * that is not a body refusal is never retried here.
   */
  const sendSized = async (
    first: RecallCreateBotRequest,
    again: () => RecallCreateBotRequest,
    key: string,
    last: boolean,
  ): Promise<RecallBot> => {
    try {
      return await deps.recall.createBot(first, { idempotencyKey: key });
    } catch (error) {
      if (sizeVariant === R1_MEET_RECALL_VARIANT || !r1MeetVideoBodyRejected(error)) throw error;
      if (!last && !r1MeetRefusalNamesVariant(error)) throw error;
      sizeVariant = R1_MEET_RECALL_VARIANT;
      deps.log.error({ error_category: R1_MEET_RECALL_VARIANT_REFUSED, ...refusalMeta(error) });
      return deps.recall.createBot(again(), { idempotencyKey: r1MeetSizeFallbackIdempotencyKey(key) });
    }
  };
  const primaryBody = (): RecallCreateBotRequest => {
    const result = build(videoSwitch.enabled, videoSource, watch);
    if (!result.ok) throw new R1MeetJobError('r1_meet_bot_body_invalid');
    return Date.parse(result.joinAt) - nowMs >= R1_MEET_MIN_JOIN_AT_LEAD_MS ? result.body : joinNow(result.body);
  };

  let created: Created;
  try {
    created = {
      bot: await sendSized(body, primaryBody, idempotencyKey, !(videoSwitch.enabled || watch !== null)),
      videoSource,
      // What this bot streams to the watcher: everything asked for, since Recall took this body.
      watch: watch === null ? null : { stream: true, video: videoSwitch.enabled && videoSource === 'candidate' },
    };
  } catch (error) {
    // The interview is never lost to the video (owner, 2026-12-02): a create Recall refused for its
    // BODY (a permanent 4xx the video fields could cause) is sent again at once WITHOUT video, under
    // its own Idempotency-Key (`<key>-nv`): a refused create made no bot, and a later run that meets the
    // same refusal (Recall replays a keyed answer for an hour) reaches the same `-nv` key, so Recall
    // answers its first bot again: never two bots for one booking. Anything else (429, 5xx, timeout,
    // 507, a key conflict) keeps today's handling and is retried WITH video. M044 S01: a refused
    // candidate body first goes back as today's video body under `<key>-base` (createAfterBodyRefusal).
    // M044 S03: a body with the integrity fields takes the same path, video on or off.
    if (!(videoSwitch.enabled || watch !== null) || !r1MeetVideoBodyRejected(error)) {
      return createFailed(deps, booking, error, meta);
    }
    const fallback = await createAfterBodyRefusal(
      deps,
      error,
      { enriched: videoSource === 'candidate' || watch !== null, videoEnabled: videoSwitch.enabled, integrity: watch !== null },
      bodyOf,
      idempotencyKey,
      sendSized,
    );
    if (!('bot' in fallback)) return createFailed(deps, booking, fallback.failure, meta);
    created = fallback;
  }
  // M044 S03: what the bot streams, recorded before the attach (a re-run replays to the same row).
  // M044 A5: from what the ACCEPTED body contained, as Recall's own answer says it (the bot's
  // recording config), not from the switches of this run: a keyed create replayed after a switch
  // changed answers the bot made from the FIRST body, so a streaming bot is recorded even when this run
  // asked for no stream, and a bot asked to stream that does not is recorded as not streaming. Only an
  // answer that does not say falls back to what this run sent. A bot that does not stream and was not
  // asked to has no row, as before.
  const streams = created.bot.watcherStream ?? created.watch;
  let recordedStream = false;
  if (streams !== null && (created.watch !== null || streams.stream)) {
    const integrityStore = watch?.store ?? deps.integrity?.store;
    if (integrityStore === undefined) {
      deps.log.error({ error_category: R1_MEET_INTEGRITY_UNWIRED });
    } else {
      await integrityStore.recordBot({
        recallBotId: created.bot.id,
        bookingId: booking.id,
        watchStream: streams.stream,
        watchVideo: streams.stream && streams.video,
      });
      recordedStream = streams.stream;
    }
  }
  const result = await attach(deps, booking, created.bot.id, createTicket, created.videoSource);
  if (recordedStream && result.outcome === 'done' && result.code === 'bot_scheduled') {
    // About four minutes before the bot joins (now, when that is past). Never fails the create.
    await queueR1IntegrityPrewake(deps, { bookingId: booking.id, recallBotId: created.bot.id }, 'join', Date.parse(built.joinAt));
  }
  return result;
}

/** The watcher's websocket base for a booking's bot, or null (see the header). */
interface IntegrityPlan {
  readonly wssBase: string;
  /** Where the bot row is written (the flow's integrity ports). */
  readonly store: Pick<R1IntegrityStore, 'recordBot'>;
}

/** Read `R1_MEET_INTEGRITY` for the booking and, only when its mode is not off, `R1_WATCH_URL`. */
function integrityPlan(deps: R1MeetFlowDeps, booking: Pick<R1MeetBooking, 'staffTrial'>): IntegrityPlan | null {
  const env = deps.env ?? process.env;
  const setting = r1IntegritySwitch(env);
  if (setting.invalid) deps.log.error({ error_category: R1_MEET_INTEGRITY_SWITCH_INVALID });
  if (r1IntegrityEffectiveMode(setting.setting, booking.staffTrial) === 'off') return null;
  let raw: unknown;
  try {
    raw = env.R1_WATCH_URL;
  } catch {
    raw = 42;
  }
  const url = parseR1WatchUrl(raw);
  if (!url.ok) {
    deps.log.error({ error_category: R1_WATCH_URL_INVALID, error_type: url.reason });
    return null;
  }
  // The bot row (0175) is written through the integrity ports; without them nothing could be recorded.
  if (deps.integrity === undefined) {
    deps.log.error({ error_category: R1_MEET_INTEGRITY_UNWIRED });
    return null;
  }
  return { wssBase: url.wssBase, store: deps.integrity.store };
}

/** The integrity ports are missing from the flow (a harness or wiring bug): no stream is asked for. */
export const R1_MEET_INTEGRITY_UNWIRED = 'r1_meet_integrity_unwired';

/** A bot Recall made, what it was created to record, and what it streams to the watcher (null: not asked). */
type Created = {
  readonly bot: RecallBot;
  readonly videoSource: R1MeetVideoSource;
  readonly watch: { readonly stream: boolean; readonly video: boolean } | null;
};

/**
 * After Recall refused the body for its body: (M044 S01, S03) a refused body that carried anything new
 * (the candidate source, the integrity fields, or both) is sent again as TODAY'S exact body (video on
 * or off, as the switch says, without any of it) under `<key>-base`, with one alert; then, video on
 * only, if that is refused for its body too (or the refused body was already today's), the no-video
 * body under `<key>-nv`, with today's alert. Answers the bot (which then streams nothing to the
 * watcher), or the create error the caller handles as today (`createFailed`).
 */
async function createAfterBodyRefusal(
  deps: R1MeetFlowDeps,
  refusal: unknown,
  sent: { readonly enriched: boolean; readonly videoEnabled: boolean; readonly integrity: boolean },
  bodyOf: (meetVideo: boolean, source: R1MeetVideoSource) => RecallCreateBotRequest,
  idempotencyKey: string,
  send: (first: RecallCreateBotRequest, again: () => RecallCreateBotRequest, key: string, last: boolean) => Promise<RecallBot>,
): Promise<Created | { readonly failure: unknown }> {
  let refused = refusal;
  const watch = sent.integrity ? { stream: false, video: false } : null;
  if (sent.enriched) {
    deps.log.error({ error_category: R1_MEET_INTEGRITY_CREATE_REJECTED, ...refusalMeta(refused) });
    const baseBody = bodyOf(sent.videoEnabled, 'speaker');
    try {
      // Without video nothing follows this body: it is the last one (the size fallback, sendSized).
      const bot = await send(
        baseBody,
        () => bodyOf(sent.videoEnabled, 'speaker'),
        r1MeetBaseIdempotencyKey(idempotencyKey),
        !sent.videoEnabled,
      );
      return { bot, videoSource: 'speaker', watch };
    } catch (baseError) {
      // A transient answer (429, 5xx, timeout, a key conflict) keeps today's handling: the next run
      // meets the same cached refusal for `<key>` and sends `<key>-base` again.
      if (!r1MeetVideoBodyRejected(baseError)) return { failure: baseError };
      refused = baseError;
    }
  }
  // Without video, today's body was the one just refused: there is nothing plainer to send.
  if (!sent.videoEnabled) return { failure: refused };
  deps.log.error({ error_category: R1_MEET_VIDEO_CREATE_REJECTED, ...refusalMeta(refused) });
  const plainBody = bodyOf(false, 'speaker');
  try {
    const bot = await send(plainBody, () => bodyOf(false, 'speaker'), r1MeetNoVideoIdempotencyKey(idempotencyKey), true);
    return { bot, videoSource: 'speaker', watch };
  } catch (plainError) {
    return { failure: plainError };
  }
}

/** The closed metadata of a refusal: Recall's category and HTTP status, never a value it sent. */
function refusalMeta(error: unknown): { error_type: string; http_status?: number } {
  return {
    error_type: isRecallError(error) ? error.category : 'unknown',
    ...(isRecallError(error) && error.httpStatus !== null ? { http_status: error.httpStatus } : {}),
  };
}

/**
 * The one alert of a create Recall refused for its body while it carried the candidate source or the
 * integrity fields (M044 S01, S03); it is then sent as today's body.
 */
export const R1_MEET_INTEGRITY_CREATE_REJECTED = 'r1_meet_integrity_create_rejected';

/** The Idempotency-Key of today's exact body after a refused candidate body: its own space, `<key>-base`. */
export function r1MeetBaseIdempotencyKey(key: string): string {
  return `${key}-base`;
}

/**
 * The one alert of a create Recall refused for its body while its size (`R1_MEET_RECALL_VARIANT`) was
 * not web_4_core: the same body is sent once more at web_4_core, and web_4_core stays for the run.
 * Closed metadata only (Recall's category and HTTP status), never the size or any value.
 */
export const R1_MEET_RECALL_VARIANT_REFUSED = 'r1_meet_recall_variant_refused';

/**
 * The one alert of a create whose structured-round read (`structuredRound`, rulings R2.5) failed: the
 * bot is created anyway, with the 90-minute call timer. No metadata, never an id.
 */
export const R1_MEET_STRUCTURED_ROUND_UNREAD = 'r1_meet_structured_round_unread';

/** The Idempotency-Key of the web_4_core retry of one refused create: its own space, `<key>-v4`. */
export function r1MeetSizeFallbackIdempotencyKey(key: string): string {
  return `${key}-v4`;
}

/** A refusal whose 400 body names the `variant` field: Recall refused the size itself. */
export function r1MeetRefusalNamesVariant(error: unknown): boolean {
  return isRecallError(error) && error.fieldCodes.includes('variant');
}

/** The one alert of a video create Recall refused for its body (then retried without video). */
export const R1_MEET_VIDEO_CREATE_REJECTED = 'r1_meet_video_create_rejected';

/** The Idempotency-Key of the no-video retry of one create: its own space, `<key>-nv`. */
export function r1MeetNoVideoIdempotencyKey(key: string): string {
  return `${key}-nv`;
}

/**
 * A refusal the video fields of the body could cause: Recall's 400 (`bad_request`, the body) or another
 * permanent 4xx it files as `http_client_error` (422 and the like). Never 401/402/403 (the key, the
 * credit, the WAF), 404/405, 409 (a key still processing), 429, 507 or a 5xx, timeout or network
 * failure: those are not about the body and keep today's handling.
 */
export function r1MeetVideoBodyRejected(error: unknown): boolean {
  if (!isRecallError(error)) return false;
  if (error.category === 'bad_request') return true;
  return error.category === 'http_client_error' && error.httpStatus !== null && error.httpStatus >= 400 && error.httpStatus <= 499
    && ![401, 402, 403, 404, 405, 409, 429].includes(error.httpStatus);
}

/** The create failed: rotate the key when Recall cached the answer, then decide (see the header). */
async function createFailed(
  deps: R1MeetFlowDeps,
  booking: R1MeetBooking,
  error: unknown,
  meta: Pick<R1MeetJobMeta, 'deferCount' | 'deferredAt'>,
): Promise<R1MeetJobResult> {
  if (!isRecallError(error)) throw error;
  if (error.rotateIdempotencyKey) {
    const rotated = await deps.store.setBot({
      bookingId: booking.id,
      action: 'rotate_key',
      expectedVersion: booking.version,
      expectedKeyAttempt: booking.keyAttempt,
      nowIso: toIso(deps.now()),
    });
    if (rotated.status === 'key_attempts_exhausted') {
      deps.log.error({ error_category: R1_MEET_ALERTS.botCreateFailed, error_type: 'key_attempts_exhausted' });
      return failPending(deps, booking, 'bot_create_failed');
    }
    if (rotated.status === 'invalid_action' || rotated.status === 'invalid_request') {
      throw new R1MeetJobError(R1_MEET_RPC_UNEXPECTED);
    }
    // Another run moved the booking on (it rotated, attached or replaced first): it owns the next step.
    if (rotated.status !== 'ok') return r1MeetIgnored(`rotate_${rotated.status}`);
  }
  if (error.retriable || r1MeetRecallRejected(error)) {
    return r1MeetRecallFailure(error, { meta, nowMs: deps.now(), log: deps.log });
  }
  if (error.httpStatus !== null && error.httpStatus >= 400 && error.httpStatus <= 499) {
    deps.log.error({
      error_category: R1_MEET_ALERTS.botCreateFailed,
      error_type: error.category,
      http_status: error.httpStatus,
    });
    return failPending(deps, booking, 'bot_create_failed');
  }
  return r1MeetRecallFailure(error, { meta, nowMs: deps.now(), log: deps.log });
}

/** Record the bot on the booking; release it when the booking cannot take it (D-S06-14). */
async function attach(
  deps: R1MeetFlowDeps,
  booking: R1MeetBooking,
  botId: string,
  createTicket: MintedR1MeetTicket | null,
  videoSource: R1MeetVideoSource,
): Promise<R1MeetJobResult> {
  const answer = await deps.store.setBot({
    bookingId: booking.id,
    action: 'attach',
    recallBotId: botId,
    videoSource,
    expectedVersion: booking.version,
    expectedKeyAttempt: booking.keyAttempt,
    nowIso: toIso(deps.now()),
  });
  switch (answer.status) {
    case 'ok':
    case 'duplicate':
      if (createTicket !== null) await armR1MeetCreateTicket(deps, booking.id, createTicket, toIso(deps.now()));
      return r1MeetProcessed('bot_scheduled');
    case 'bot_in_use':
      deps.log.error({ error_category: R1_MEET_ALERTS.botInUse });
      return r1MeetIgnored('attach_bot_in_use');
    case 'version_conflict':
    case 'not_allowed':
    case 'bot_conflict':
    case 'in_past':
    case 'round_not_live':
    case 'not_found':
      // An orphan: ours, at Recall, on no booking. Its release is queued before anything else.
      await deps.enqueue(r1MeetJobs.botRelease(botId, booking.id));
      if (answer.status === 'in_past') return failPending(deps, booking, 'in_past');
      if (answer.status === 'round_not_live') return failPending(deps, booking, 'round_expired');
      return r1MeetIgnored(`attach_${answer.status}`);
    default:
      throw new R1MeetJobError(R1_MEET_RPC_UNEXPECTED);
  }
}
