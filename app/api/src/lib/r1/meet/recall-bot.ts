/**
 * R1-over-Meet: the Recall create-bot request for one booking, built from its objective profile.
 *
 * Booking source (D-M034-11): HR schedules the interview in Ashby with "Dex (AI Interviewer)" as an
 * interviewer, Ashby creates the Google Meet, and the Ashby interview-schedule webhooks
 * (`ashby-schedule.ts`) become a booking row. The caller is the Meet runtime (M034 S06): for each
 * eligible Dex event it passes the booking and the settings it got from the Meet config; this module
 * only turns them into the exact `POST /api/v1/bot/` body and the Idempotency-Key, and refuses
 * anything malformed with a fixed reason, before any network call.
 *
 * A booking the candidate made on the public R1 booking page (M035, source `public_page`) has no Ashby
 * event: its body is built the same way, and its Idempotency-Key lives in its own space,
 * `r1-meet-pb-<booking id>-v<version>-k<keyAttempt>` (`r1MeetPublicCreateBotIdempotencyKey`), next to
 * the Ashby `r1-meet-<event id>-v<version>-k<keyAttempt>`. `r1MeetBookingIdempotencyKey` picks by source.
 *
 * Pure: no environment, no I/O, no clock and no logging (`r1MeetRecallVariantSwitch` reads only the
 * map its caller hands it).
 *
 * The body (S01 plan section 4) asks Recall for as little as possible:
 *  - the canonical Meet link, the bot's display name and `join_at` = slot start minus the join lead
 *    (S01 plan R32: the profile's `botJoinLeadSec`, 120 s for Dex, unless the caller passes a
 *    `joinLeadSec` override of 0..900 s). The builder has no clock: the caller decides whether
 *    `join_at` is at least `RECALL_SCHEDULED_BOT_MIN_LEAD_MS` away (a scheduled bot, which never gets
 *    507) or not (an ad-hoc bot, which may get 507 and is retried by the durable queue);
 *  - the `web_4_core` Google Meet variant (or the caller's `variant`, `R1_MEET_RECALL_VARIANT`) and
 *    the profile's automatic-leave timers (`in_call_recording_timeout` 5400 instead of 2700 only with
 *    `structuredInterview: true`, profiles.ts `R1_MEET_STRUCTURED_CALL`);
 *  - explicit bot detection from the profile (M035 S09): the participant-name heuristic activates
 *    only after the longest stay the other timers allow, so a candidate whose Meet name contains
 *    "assistant", "recorder" or "notetaker" never makes the bot leave; the no-speech heuristic keeps
 *    Recall's default timers. `silence_detection` is not sent (its default cannot fire before the
 *    in-call-recording cap);
 *  - a minimal recording config: no transcript, no video, no meeting metadata; only participant
 *    join/leave events, pushed to our real-time webhook and kept for the profile's retention hours.
 *    It is the server-side "a human is in the call" signal. With `meetVideo` the mixed MP4 too, in
 *    `speaker_view`, or (M044 S01, `videoSource: 'candidate'`) in `gallery_view_v2` with the
 *    per-participant MP4s; nothing else of the body changes. With `integrity` (M044 S03) the call is
 *    also streamed to the integrity watcher: separate raw audio, the candidate's live H.264 (candidate
 *    source only) and a second realtime endpoint, the watcher's websocket, after our webhook;
 *  - the profile's disclosure (Dex is an AI interviewer and the call is recorded), posted to
 *    everyone in the chat and pinned when the bot joins, and re-sent to everyone (host included)
 *    each time a participant joins, so a candidate who joins after the bot sees it even when the
 *    Workspace's continuous chat hides the pin (M035 S09). It is a notice only: consent was attested
 *    by HR when they scheduled the Dex interview in Ashby (consent mode `hr_attested_ashby`);
 *  - `output_media` (our bridge page as the bot's camera) only when a page URL is given, and only
 *    ever of kind `webpage`; without it the caller can arm the camera mid-call instead;
 *  - `google_meet` (signed-in bot) only when a login group is configured; the default guest bot
 *    sends none;
 *  - `metadata` = our booking row id and the profile id only: no name, email or other personal data.
 */

import { normalizeGoogleMeetUrl } from '../../../integrations/google-meet/url.js';
import { isRecallIsoDateTime } from '../../../integrations/recall/client.js';
import {
  RECALL_GOOGLE_MEET_VARIANTS,
  type RecallCreateBotRequest,
  type RecallGoogleMeetVariant,
  type RecallRealtimeEndpoint,
  type RecallRealtimeEvent,
  type RecallWatchRealtimeEvent,
} from '../../../integrations/recall/types.js';
import {
  R1_MEET_VIDEO_RECALL_RETENTION_HOURS,
  type R1MeetScreenshareLayout,
  type R1MeetVideoSource,
} from './video-config.js';
import { R1_MEET_STRUCTURED_CALL, getR1MeetProfile } from './profiles.js';

/** The Google Meet bot machine size R1 uses by default. */
export const R1_MEET_RECALL_VARIANT: RecallGoogleMeetVariant = 'web_4_core';

/** The alert of a malformed `R1_MEET_RECALL_VARIANT` value. */
export const R1_MEET_RECALL_VARIANT_INVALID = 'r1_meet_recall_variant_invalid';

/**
 * The bot machine size switch (2026-12-18, audio RCA: the `web_4_core` bot, 2.25 cores and no WebGL,
 * is short of CPU in every call). `R1_MEET_RECALL_VARIANT` on the API, read by the caller when a bot
 * is created (bot-flow.ts) and handed here as a map: this function reads nothing else.
 *
 *   unset or blank                     `web_4_core` (today), the create body byte for byte as before
 *   `web`, `web_4_core`, `web_gpu`     that size (Recall's documented Google Meet variants; trimmed,
 *                                      any case). `web_gpu` costs more: the owner's decision.
 *   anything else                      `web_4_core` and `invalid` (one closed alert by the caller;
 *                                      the value is never logged)
 *
 * Never throws. Only bots created after a change pick it up.
 */
export function r1MeetRecallVariantSwitch(source: NodeJS.ProcessEnv | undefined): {
  readonly variant: RecallGoogleMeetVariant;
  readonly invalid: boolean;
} {
  let raw: unknown;
  try {
    raw = source?.R1_MEET_RECALL_VARIANT;
  } catch {
    // A read that throws (an env object with a getter) is a malformed value: the default plus the alert.
    raw = Number.NaN;
  }
  if (raw === undefined || raw === null) return Object.freeze({ variant: R1_MEET_RECALL_VARIANT, invalid: false });
  if (typeof raw !== 'string') return Object.freeze({ variant: R1_MEET_RECALL_VARIANT, invalid: true });
  const value = raw.trim().toLowerCase();
  if (value === '') return Object.freeze({ variant: R1_MEET_RECALL_VARIANT, invalid: false });
  const known = (RECALL_GOOGLE_MEET_VARIANTS as readonly string[]).includes(value);
  return Object.freeze({ variant: known ? (value as RecallGoogleMeetVariant) : R1_MEET_RECALL_VARIANT, invalid: !known });
}

/** The only real-time events R1 asks Recall for. */
export const R1_MEET_REALTIME_EVENTS: readonly RecallRealtimeEvent[] = Object.freeze([
  'participant_events.join',
  'participant_events.leave',
] as const);

/**
 * The four participant media events (`R1_MEET_MEDIA_REQUIRED` = observe or on, media-config.ts),
 * asked for AFTER join and leave only when the caller passes `mediaEvents: true`. Recall documents
 * them ("A participant muted their microphone.") but not which platforms send them: whether Google
 * Meet does is UNPROVEN until the first real call. Frozen.
 */
export const R1_MEET_MEDIA_REALTIME_EVENTS: readonly RecallRealtimeEvent[] = Object.freeze([
  'participant_events.microphone_on',
  'participant_events.microphone_off',
  'participant_events.webcam_on',
  'participant_events.webcam_off',
] as const);

/**
 * The integrity watcher's websocket events (M044 S03, contracts 4.3), in the contract's order. The
 * candidate's live H.264 comes first and only with the candidate video source. Frozen.
 */
export const R1_MEET_WATCH_REALTIME_EVENTS: readonly RecallWatchRealtimeEvent[] = Object.freeze([
  'video_separate_h264.data',
  'audio_separate_raw.data',
  'participant_events.join',
  'participant_events.leave',
  'participant_events.screenshare_on',
  'participant_events.screenshare_off',
] as const);

export interface R1MeetBotBooking {
  /** The booking row id: a lowercase UUID. */
  readonly bookingId: string;
  /** The Meet link from the booking; normalised to `https://meet.google.com/<code>`. */
  readonly meetingUrl: string;
  /** The booked slot's start: a valid Date or a strict ISO 8601 date-time with an offset. */
  readonly slotStart: Date | string;
}

export interface R1MeetBotSettings {
  /** Where Recall pushes participant events: https, no credentials, no fragment. */
  readonly realtimeWebhookUrl: string;
  /** Overrides the profile's display name; null = the profile's name. */
  readonly botNameOverride: string | null;
  /** Recall Google login group for a signed-in bot; null = the bot joins signed out. */
  readonly googleLoginGroupId: string | null;
  /** Our bridge page as the bot's camera; absent or null = no output media at creation. */
  readonly outputMediaUrl?: string | null;
  /**
   * Seconds before the slot start the bot joins: an integer 0..900. Absent or null = the profile's
   * `botJoinLeadSec` (S01 plan R32).
   */
  readonly joinLeadSec?: number | null;
  /**
   * Record the mixed Meet video (`R1_MEET_VIDEO_ENABLED`, read by the caller when the bot is
   * created; video-config.ts). Absent or false = the body that shipped before the switch, byte for
   * byte.
   */
  readonly meetVideo?: boolean;
  /**
   * Subscribe to the four media events too (`R1_MEET_MEDIA_REQUIRED` = observe or on, read by the
   * caller when the bot is created; media-config.ts). Absent or false = the body that shipped before
   * the switch, byte for byte.
   */
  readonly mediaEvents?: boolean;
  /**
   * Whose picture the mixed MP4 shows (`R1_MEET_VIDEO_SOURCE`, M044 S01, read by the caller when the
   * bot is created; video-config.ts). Read only with `meetVideo: true`. `candidate` = Recall's
   * `gallery_view_v2` layout, the screen-share placement of `screenshareLayout` and the per-participant
   * MP4s; absent, `speaker` or any other value = the video body that shipped before, byte for byte.
   */
  readonly videoSource?: R1MeetVideoSource;
  /**
   * Where the camera goes while the candidate shares their screen (`R1_MEET_SCREENSHARE_LAYOUT`).
   * Read only with the candidate source. `overlap` = over the shared screen; absent or any other
   * value = `beside`.
   */
  readonly screenshareLayout?: R1MeetScreenshareLayout;
  /**
   * Stream the call to the integrity watcher (M044 S03, contracts 4.3; `R1_MEET_INTEGRITY` not off for
   * the booking and `R1_WATCH_URL` set, read by the caller when the bot is created). `wssBase` is the
   * watcher's `wss://<host>` (watch-client.ts `parseR1WatchUrl`). Adds Recall's separate raw audio, the
   * candidate's live H.264 (only with the candidate source while video is on) and a second realtime
   * endpoint, a websocket to `<wssBase>/v1/recall/<booking id>/`. Absent or null = the body without
   * any of it, byte for byte.
   */
  readonly integrity?: { readonly wssBase: string } | null;
  /**
   * The bot machine size (`R1_MEET_RECALL_VARIANT`, read by the caller with
   * `r1MeetRecallVariantSwitch`). Absent, or anything that is not one of Recall's Google Meet
   * variants = `web_4_core`, the body that shipped before the switch, byte for byte. Never a failure.
   */
  readonly variant?: RecallGoogleMeetVariant;
  /**
   * The booking's round runs a structured Lexy bot (no time pressure, rulings R2.5; decided by the
   * caller when the bot is created): `in_call_recording_timeout` is `R1_MEET_STRUCTURED_CALL`'s 5400 s.
   * Absent or anything but `true` = the profile's timer, the body that shipped before, byte for byte.
   */
  readonly structuredInterview?: boolean;
}

/** The longest join lead the builder accepts, in seconds. */
export const R1_MEET_MAX_JOIN_LEAD_SEC = 900;

/** Every reason the builder refuses a booking, in the order the checks run. Frozen. */
export const R1_MEET_CREATE_BOT_FAILURES = Object.freeze([
  'unknown_profile',
  'invalid_booking_id',
  'invalid_meeting_url',
  'invalid_join_lead',
  'invalid_slot_start',
  'invalid_realtime_url',
  'invalid_output_media_url',
  'invalid_login_group_id',
  'invalid_bot_name',
  // M044 S03: an integrity websocket base that is not `wss://<host>` (the caller validates it first).
  'invalid_watch_url',
] as const);

export type R1MeetCreateBotFailure = (typeof R1_MEET_CREATE_BOT_FAILURES)[number];

export type R1MeetCreateBotResult =
  | { readonly ok: true; readonly body: RecallCreateBotRequest; readonly joinAt: string }
  | { readonly ok: false; readonly reason: R1MeetCreateBotFailure };

const BOOKING_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Ashby ids are UUIDs, delivered in either case (S01 plan R24). */
const ASHBY_EVENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A public booking's own row id, accepted in either case and lower-cased into its key (M035). */
const PUBLIC_BOOKING_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGIN_GROUP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const MAX_URL_LENGTH = 2048;
/** Recall's `bot_name` limit, and the Meet config's. */
const MAX_BOT_NAME_LENGTH = 100;
// Control, format (zero-width, bidi overrides), surrogate, private-use and line/paragraph separators:
// none of them belongs in a name shown to a candidate (same rule as the Meet config reader).
const NAME_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/u;
const SURROUNDING_SPACE = /^\s|\s$/u;

/** An https URL with a host, printable ASCII, at most 2048 characters, no userinfo. */
function isHttpsUrl(raw: unknown, allowFragment: boolean): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) return false;
  if (!PRINTABLE_ASCII.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== '') return false;
  return allowFragment || (url.hash === '' && !raw.includes('#'));
}

/** `wss://<host>[:port]` and nothing else (no path, query, fragment or credentials). */
function isWatchBase(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH || !PRINTABLE_ASCII.test(raw)) return false;
  if (raw.includes('?') || raw.includes('#') || raw.includes('@')) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'wss:' && url.hostname !== '' && url.pathname === '/' && raw === `wss://${url.host}`;
}

function isBotName(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= MAX_BOT_NAME_LENGTH &&
    !NAME_FORBIDDEN.test(raw) &&
    !SURROUNDING_SPACE.test(raw)
  );
}

/** The join lead in seconds: the profile default when absent or null, else an integer 0..900. */
function joinLeadSeconds(raw: unknown, profileDefault: number): number | null {
  if (raw === undefined || raw === null) return profileDefault;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > R1_MEET_MAX_JOIN_LEAD_SEC) return null;
  return raw;
}

/** Epoch ms of the slot start, or null when it is not a valid Date or strict ISO date-time. */
function slotStartMs(raw: unknown): number | null {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (!isRecallIsoDateTime(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/** `toISOString()` of `ms` when it is a four-digit-year instant Recall accepts, else null. */
function isoInstant(ms: number): string | null {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return null;
  const iso = date.toISOString();
  return isRecallIsoDateTime(iso) ? iso : null;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * The Recall create-bot body for `booking` under objective profile `profileId`, or a fixed failure
 * reason. Checks run in the order of `R1_MEET_CREATE_BOT_FAILURES`; nothing is echoed back on failure.
 */
export function buildR1MeetCreateBotRequest(
  profileId: string,
  booking: R1MeetBotBooking,
  settings: R1MeetBotSettings,
): R1MeetCreateBotResult {
  const profile = getR1MeetProfile(profileId);
  if (!profile) return { ok: false, reason: 'unknown_profile' };
  if (typeof booking !== 'object' || booking === null) return { ok: false, reason: 'invalid_booking_id' };
  if (typeof booking.bookingId !== 'string' || !BOOKING_ID_RE.test(booking.bookingId)) {
    return { ok: false, reason: 'invalid_booking_id' };
  }
  const meetingUrl = normalizeGoogleMeetUrl(booking.meetingUrl);
  if (meetingUrl === null) return { ok: false, reason: 'invalid_meeting_url' };
  const settingsIsObject = typeof settings === 'object' && settings !== null;
  const joinLeadSec = joinLeadSeconds(settingsIsObject ? settings.joinLeadSec : undefined, profile.botJoinLeadSec);
  if (joinLeadSec === null) return { ok: false, reason: 'invalid_join_lead' };
  const slotMs = slotStartMs(booking.slotStart);
  const joinAt = slotMs === null ? null : isoInstant(slotMs - joinLeadSec * 1000);
  if (joinAt === null) return { ok: false, reason: 'invalid_slot_start' };

  if (!settingsIsObject) return { ok: false, reason: 'invalid_realtime_url' };
  if (!isHttpsUrl(settings.realtimeWebhookUrl, false)) return { ok: false, reason: 'invalid_realtime_url' };
  const outputMediaUrl = settings.outputMediaUrl ?? null;
  if (outputMediaUrl !== null && !isHttpsUrl(outputMediaUrl, true)) {
    return { ok: false, reason: 'invalid_output_media_url' };
  }
  const loginGroupId = settings.googleLoginGroupId ?? null;
  if (loginGroupId !== null && (typeof loginGroupId !== 'string' || !LOGIN_GROUP_ID_RE.test(loginGroupId))) {
    return { ok: false, reason: 'invalid_login_group_id' };
  }
  const botName = settings.botNameOverride ?? profile.botDisplayName;
  if (!isBotName(botName)) return { ok: false, reason: 'invalid_bot_name' };
  const integrity = settings.integrity ?? null;
  if (integrity !== null && (typeof integrity !== 'object' || !isWatchBase(integrity.wssBase))) {
    return { ok: false, reason: 'invalid_watch_url' };
  }

  const leave = profile.automaticLeave;
  const detection = leave.botDetection;
  const realtimeEvents: RecallRealtimeEvent[] = settings.mediaEvents === true
    ? [...R1_MEET_REALTIME_EVENTS, ...R1_MEET_MEDIA_REALTIME_EVENTS]
    : [...R1_MEET_REALTIME_EVENTS];
  const candidateVideo = settings.meetVideo === true && settings.videoSource === 'candidate';
  // M044 S03: our webhook stays first; the watcher's websocket follows it only with integrity.
  const realtimeEndpoints: RecallRealtimeEndpoint[] = [
    { type: 'webhook' as const, url: settings.realtimeWebhookUrl, events: realtimeEvents },
    ...(integrity === null
      ? []
      : [{
          type: 'websocket' as const,
          url: `${integrity.wssBase}/v1/recall/${booking.bookingId}/`,
          events: R1_MEET_WATCH_REALTIME_EVENTS.filter((event) => candidateVideo || event !== 'video_separate_h264.data'),
        }]),
  ];
  /** The watcher's separate raw audio (M044 S03): only with integrity. */
  const separateAudio = integrity === null ? {} : { audio_separate_raw: {} };
  // The machine size: a known Recall variant, else today's (never a failure: the interview comes first).
  const variant: RecallGoogleMeetVariant = (RECALL_GOOGLE_MEET_VARIANTS as readonly unknown[]).includes(settings.variant)
    ? (settings.variant as RecallGoogleMeetVariant)
    : R1_MEET_RECALL_VARIANT;
  const body: RecallCreateBotRequest = {
    meeting_url: meetingUrl,
    bot_name: botName,
    join_at: joinAt,
    variant: { google_meet: variant },
    ...(outputMediaUrl !== null
      ? { output_media: { camera: { kind: 'webpage' as const, config: { url: outputMediaUrl } } } }
      : {}),
    automatic_leave: {
      waiting_room_timeout: leave.waitingRoomTimeoutSec,
      noone_joined_timeout: leave.nooneJoinedTimeoutSec,
      everyone_left_timeout: { timeout: leave.everyoneLeftTimeoutSec },
      in_call_not_recording_timeout: leave.inCallNotRecordingTimeoutSec,
      in_call_recording_timeout: settings.structuredInterview === true
        ? R1_MEET_STRUCTURED_CALL.inCallRecordingTimeoutSec
        : leave.inCallRecordingTimeoutSec,
      bot_detection: {
        using_participant_events: {
          timeout: detection.participantEvents.timeoutSec,
          activate_after: detection.participantEvents.activateAfterSec,
        },
        using_participant_names: {
          matches: [...detection.participantNames.matches],
          timeout: detection.participantNames.timeoutSec,
          activate_after: detection.participantNames.activateAfterSec,
        },
      },
    },
    recording_config: candidateVideo
      ? {
          // R1_MEET_VIDEO_SOURCE (M044 S01): the video body below with the candidate's own picture
          // only. gallery_view_v2 is built from the participants' streams, which never include the
          // bot; the camera stays beside (or over) a screen share; the per-participant MP4s are
          // deleted at Recall with the rest by the recording lane's delete_media.
          transcript: null,
          video_mixed_mp4: {},
          video_mixed_layout: 'gallery_view_v2' as const,
          video_mixed_participant_video_when_screenshare: settings.screenshareLayout === 'overlap'
            ? ('overlap' as const)
            : ('beside' as const),
          video_separate_mp4: {},
          // M044 S03: the candidate's live H.264 and the separate raw audio, for the watcher.
          ...(integrity === null ? {} : { video_separate_h264: {} }),
          ...separateAudio,
          include_bot_in_recording: { audio: true },
          meeting_metadata: null,
          participant_events: {},
          start_recording_on: 'participant_join' as const,
          retention: { type: 'timed' as const, hours: R1_MEET_VIDEO_RECALL_RETENTION_HOURS },
          realtime_endpoints: realtimeEndpoints,
        }
      : settings.meetVideo === true
      ? {
          // R1_MEET_VIDEO_ENABLED: the mixed MP4, active speaker, the bot's own audio included, kept
          // 48 hours at most (the recording lane deletes it as soon as our copy is verified).
          transcript: null,
          video_mixed_mp4: {},
          video_mixed_layout: 'speaker_view' as const,
          ...separateAudio,
          include_bot_in_recording: { audio: true },
          meeting_metadata: null,
          participant_events: {},
          start_recording_on: 'participant_join' as const,
          retention: { type: 'timed' as const, hours: R1_MEET_VIDEO_RECALL_RETENTION_HOURS },
          realtime_endpoints: realtimeEndpoints,
        }
      : {
          transcript: null,
          video_mixed_mp4: null,
          ...separateAudio,
          meeting_metadata: null,
          participant_events: {},
          start_recording_on: 'participant_join' as const,
          retention: { type: 'timed' as const, hours: profile.participantMetadataRetentionHours },
          realtime_endpoints: realtimeEndpoints,
        },
    chat: {
      on_bot_join: { send_to: 'everyone', message: profile.disclosureChatMessage, pin: true },
      on_participant_join: { message: profile.disclosureChatMessage, exclude_host: false },
    },
    ...(loginGroupId !== null ? { google_meet: { google_login_group_id: loginGroupId.toLowerCase() } } : {}),
    metadata: { booking_id: booking.bookingId, profile: profile.id },
  };
  return { ok: true, body: deepFreeze(body), joinAt };
}

/**
 * The Idempotency-Key for creating the bot of one Ashby interview event (S01 plan R7, revised by the
 * PR #433 review F1): `r1-meet-<ashbyEventId lower-cased>-v<version>-k<keyAttempt>`.
 *
 * Recall caches the response of a keyed create under key + method + path for an hour, errors
 * included (400 and 500), and replays it to every request with the same key. So the key must change
 * whenever the runtime (S06) starts a NEW create, and must stay the same when it retries the SAME one:
 *  - `version` is the booking row's version: S06 bumps it whenever it deletes a bot and creates a new
 *    one (a reschedule or a new Meet link), so the cache never hands back the deleted bot;
 *  - `keyAttempt` (stored on the booking, starting at 0) is bumped whenever `createBot` throws a
 *    `RecallError` with `rotateIdempotencyKey: true` (a cached 4xx/5xx), so a transient 500, or a 400
 *    from a setting the operator then fixed, is not replayed for an hour;
 *  - neither changes on a network failure, a timeout, 429, 507, a 409 `idempotency_in_progress` or a
 *    502/503/504: that create may still finish, or may already have made the bot, and the same key
 *    is what returns it.
 * A 500 that Recall sent AFTER creating a bot could leave a second bot once the key rotates; both
 * carry `metadata.booking_id`, so S06 deletes any bot that is not the booking's current one.
 *
 * The result always satisfies `RECALL_IDEMPOTENCY_KEY_RE` (at most 80 characters). Throws a
 * `TypeError` with a fixed message (never echoing the input) on a non-UUID event id, or on a version
 * or key attempt that is not a non-negative safe integer, checked in that order.
 * A public-page booking has no Ashby event: its key is `r1MeetPublicCreateBotIdempotencyKey` (M035).
 */
export function r1MeetCreateBotIdempotencyKey(ashbyEventId: string, version: number, keyAttempt: number): string {
  if (typeof ashbyEventId !== 'string' || !ASHBY_EVENT_ID_RE.test(ashbyEventId)) {
    throw new TypeError('r1_meet_idempotency_invalid_event_id');
  }
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    throw new TypeError('r1_meet_idempotency_invalid_version');
  }
  if (typeof keyAttempt !== 'number' || !Number.isSafeInteger(keyAttempt) || keyAttempt < 0) {
    throw new TypeError('r1_meet_idempotency_invalid_key_attempt');
  }
  return `r1-meet-${ashbyEventId.toLowerCase()}-v${version}-k${keyAttempt}`;
}

/**
 * The Idempotency-Key for creating the bot of one public-page booking (M035; there is no Ashby event):
 * `r1-meet-pb-<booking id lower-cased>-v<version>-k<keyAttempt>`. `version` and `keyAttempt` change
 * exactly as for an Ashby booking (see `r1MeetCreateBotIdempotencyKey`). The space is disjoint from the
 * Ashby one: the ninth character of an Ashby key is a hex digit, of a public key the `p` of `pb-`.
 *
 * The result always satisfies `RECALL_IDEMPOTENCY_KEY_RE` (at most 83 characters). Throws a
 * `TypeError` with a fixed message (never echoing the input) on a non-UUID booking id, or on a version
 * or key attempt that is not a non-negative safe integer, checked in that order.
 */
export function r1MeetPublicCreateBotIdempotencyKey(bookingId: string, version: number, keyAttempt: number): string {
  if (typeof bookingId !== 'string' || !PUBLIC_BOOKING_ID_RE.test(bookingId)) {
    throw new TypeError('r1_meet_idempotency_invalid_booking_id');
  }
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    throw new TypeError('r1_meet_idempotency_invalid_version');
  }
  if (typeof keyAttempt !== 'number' || !Number.isSafeInteger(keyAttempt) || keyAttempt < 0) {
    throw new TypeError('r1_meet_idempotency_invalid_key_attempt');
  }
  return `r1-meet-pb-${bookingId.toLowerCase()}-v${version}-k${keyAttempt}`;
}

/**
 * What the key picker reads of a booking. Structural on purpose: this module stays pure and imports
 * nothing from the runtime store, whose `R1MeetBooking` union satisfies it.
 */
export type R1MeetBotKeyBooking =
  | {
      readonly source: 'ashby';
      readonly eventId: string;
      readonly id: string;
      readonly version: number;
      readonly keyAttempt: number;
    }
  | {
      readonly source: 'public_page';
      readonly eventId: null;
      readonly id: string;
      readonly version: number;
      readonly keyAttempt: number;
    };

/**
 * The create Idempotency-Key of `booking`, by its source: an Ashby booking keys on its Ashby event id
 * (`r1MeetCreateBotIdempotencyKey`, unchanged), a public-page booking on its own row id
 * (`r1MeetPublicCreateBotIdempotencyKey`). Any other source throws
 * `TypeError('r1_meet_idempotency_invalid_source')`; the two key functions throw their own fixed messages.
 */
export function r1MeetBookingIdempotencyKey(booking: R1MeetBotKeyBooking): string {
  if (typeof booking !== 'object' || booking === null) throw new TypeError('r1_meet_idempotency_invalid_source');
  if (booking.source === 'ashby') {
    return r1MeetCreateBotIdempotencyKey(booking.eventId, booking.version, booking.keyAttempt);
  }
  if (booking.source === 'public_page') {
    return r1MeetPublicCreateBotIdempotencyKey(booking.id, booking.version, booking.keyAttempt);
  }
  throw new TypeError('r1_meet_idempotency_invalid_source');
}
