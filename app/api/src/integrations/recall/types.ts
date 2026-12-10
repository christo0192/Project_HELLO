/**
 * recall/types.ts — the Recall.ai request types we send (vendor snake_case) and the closed,
 * camelCase Bot shape we keep.
 *
 * The request types are deliberately NARROWER than Recall's API: they only admit what R1-over-Meet
 * uses. In particular the output-media camera kind is the literal `'webpage'` and nothing else (S01
 * plan R8): the client re-checks it at run time, because a cast can defeat a type.
 *
 * Field names and enums follow Recall's Create Bot OpenAPI (BotRequest, AutomaticLeaveRequest,
 * AutomaticLeaveBotDetectionRequest, BotRecordingConfigRequest, ChatRequest, ChatOnBotJoinRequest,
 * ChatOnParticipantJoinRequest, OutputMediaWebpageRequest, GoogleMeetRequest).
 */

/** Every REST operation the client performs; the name used in logs and errors. */
export type RecallOperation =
  | 'bot.create'
  | 'bot.get'
  | 'bot.delete_scheduled'
  | 'bot.leave_call'
  | 'bot.output_media.start'
  | 'bot.output_media.stop'
  // R1 Meet video (R1_MEET_VIDEO_ENABLED): the mixed MP4's state and link, and its early delete.
  | 'bot.get_media'
  | 'bot.delete_media';

/** Google Meet bot machine sizes Recall offers. R1 uses `web_4_core`. */
export const RECALL_GOOGLE_MEET_VARIANTS = Object.freeze(['web', 'web_4_core', 'web_gpu'] as const);
export type RecallGoogleMeetVariant = (typeof RECALL_GOOGLE_MEET_VARIANTS)[number];

/** The only output media we ever send: our own web page as the bot's camera. */
export interface RecallOutputMediaRequest {
  readonly camera: {
    readonly kind: 'webpage';
    readonly config: { readonly url: string };
  };
}

/**
 * Recall `AutomaticLeaveBotDetectionRequest`: when the bot leaves because every other participant
 * looks like a bot. `activate_after` counts seconds from recording start. Recall's limits: every
 * `timeout` >= 10, every `activate_after` >= 1, each `matches` item at least one character; the
 * three fields of `using_participant_names` are all required when that block is sent.
 */
export interface RecallBotDetectionRequest {
  /** No audio or screenshare activity for the whole call. */
  readonly using_participant_events?: { readonly timeout?: number; readonly activate_after?: number };
  /** A participant whose name contains any of `matches` (case-insensitive). */
  readonly using_participant_names?: {
    readonly matches: readonly string[];
    readonly timeout: number;
    readonly activate_after: number;
  };
}

export interface RecallAutomaticLeaveRequest {
  readonly waiting_room_timeout?: number;
  readonly noone_joined_timeout?: number;
  readonly everyone_left_timeout?: { readonly timeout: number; readonly activate_after?: number | null };
  readonly in_call_not_recording_timeout?: number;
  readonly in_call_recording_timeout?: number;
  readonly bot_detection?: RecallBotDetectionRequest;
}

/**
 * The realtime events R1 asks for: whether a human is in the call, and (only with
 * `R1_MEET_MEDIA_REQUIRED` = observe or on) whether that person's microphone and camera are on.
 */
export type RecallRealtimeEvent =
  | 'participant_events.join'
  | 'participant_events.leave'
  | 'participant_events.microphone_on'
  | 'participant_events.microphone_off'
  | 'participant_events.webcam_on'
  | 'participant_events.webcam_off';

export interface RecallRealtimeWebhookEndpoint {
  readonly type: 'webhook';
  readonly url: string;
  readonly events: readonly RecallRealtimeEvent[];
}

/**
 * The events the integrity watcher's websocket asks for (M044 S03, contracts 4.3): the candidate's live
 * H.264 (only with the candidate video source), the separate raw audio, joins and leaves, and screen
 * share on and off.
 */
export type RecallWatchRealtimeEvent =
  | 'video_separate_h264.data'
  | 'audio_separate_raw.data'
  | 'participant_events.join'
  | 'participant_events.leave'
  | 'participant_events.screenshare_on'
  | 'participant_events.screenshare_off';

/** The integrity watcher's realtime endpoint (M044 S03): Recall connects to it as a websocket client. */
export interface RecallRealtimeWebsocketEndpoint {
  readonly type: 'websocket';
  /** `wss://<watcher host>/v1/recall/<booking id>/` (Recall needs the trailing slash). */
  readonly url: string;
  readonly events: readonly RecallWatchRealtimeEvent[];
}

export type RecallRealtimeEndpoint = RecallRealtimeWebhookEndpoint | RecallRealtimeWebsocketEndpoint;

/**
 * The minimal recording config (S01 plan R10): no video, no transcript, no meeting metadata, only
 * participant events, retained for an hour, pushed to our realtime webhook. With the Meet video switch
 * on (`R1_MEET_VIDEO_ENABLED`): the mixed MP4 (`video_mixed_mp4: {}`) in active-speaker layout with the
 * bot's own audio included, retained 48 hours as the backstop of our early `delete_media`. With the
 * candidate source (`R1_MEET_VIDEO_SOURCE`, M044 S01): the same, in `gallery_view_v2` (built from the
 * participants' own streams, which never include the bot's picture), with the camera beside or over a
 * screen share, plus Recall's per-participant MP4s (`video_separate_mp4: {}`).
 */
export interface RecallRecordingConfigRequest {
  readonly transcript?: null;
  readonly video_mixed_mp4?: null | Readonly<Record<string, never>>;
  readonly video_mixed_layout?: 'speaker_view' | 'gallery_view_v2';
  readonly video_mixed_participant_video_when_screenshare?: 'beside' | 'overlap';
  readonly video_separate_mp4?: Readonly<Record<string, never>>;
  /** M044 S03 (integrity, candidate video source only): the candidate's live H.264 for the watcher. */
  readonly video_separate_h264?: Readonly<Record<string, never>>;
  /** M044 S03 (integrity): each participant's own raw audio for the watcher. */
  readonly audio_separate_raw?: Readonly<Record<string, never>>;
  readonly include_bot_in_recording?: { readonly audio: boolean };
  readonly meeting_metadata?: null;
  readonly participant_events?: Readonly<Record<string, never>>;
  readonly start_recording_on?: 'call_join' | 'participant_join' | 'participant_speak';
  readonly retention?: { readonly type: 'timed'; readonly hours: number };
  /** Our webhook, and (M044 S03, integrity on) the watcher's websocket after it. */
  readonly realtime_endpoints?: readonly RecallRealtimeEndpoint[];
}

export interface RecallChatOnBotJoinRequest {
  readonly send_to: 'host' | 'everyone' | 'everyone_except_host';
  readonly message: string;
  readonly pin?: boolean;
}

/**
 * Recall `ChatOnParticipantJoinRequest`: the message is sent every time a participant joins, and
 * every participant sees it. Both fields are required by Recall.
 */
export interface RecallChatOnParticipantJoinRequest {
  readonly message: string;
  readonly exclude_host: boolean;
}

/** Recall `ChatRequest`. */
export interface RecallChatRequest {
  readonly on_bot_join?: RecallChatOnBotJoinRequest;
  readonly on_participant_join?: RecallChatOnParticipantJoinRequest;
}

/** `POST /api/v1/bot/` body. Only `meeting_url` is required by Recall. */
export interface RecallCreateBotRequest {
  /** Must already be the canonical `https://meet.google.com/<code>` (normalizeGoogleMeetUrl). */
  readonly meeting_url: string;
  readonly bot_name?: string;
  /** ISO 8601. At least 10 min ahead makes a scheduled bot, which never gets 507. */
  readonly join_at?: string;
  readonly variant?: { readonly google_meet: RecallGoogleMeetVariant };
  readonly output_media?: RecallOutputMediaRequest;
  readonly automatic_leave?: RecallAutomaticLeaveRequest;
  readonly recording_config?: RecallRecordingConfigRequest | null;
  readonly chat?: RecallChatRequest;
  readonly google_meet?: { readonly google_login_group_id: string };
  readonly metadata?: Readonly<Record<string, string>>;
}

/**
 * The media of a bot's FIRST recording as `GET /api/v1/bot/{id}/` shows it (R1 Meet video): a closed
 * shape read from `recordings[0]`. Nothing else of the bot is kept. `downloadUrl` is a pre-signed
 * https link (fetched with NO Authorization header; it expires) and is never logged.
 */
export interface RecallBotMedia {
  readonly id: string;
  /** How many recordings the bot has (only the first is read). */
  readonly recordingCount: number;
  /** `recordings[0].started_at` (ISO 8601), or null. */
  readonly recordingStartedAt: string | null;
  /** `recordings[0].status.code` (`processing`, `done`, `failed`, `deleted`, ...), lower-cased, or null. */
  readonly recordingStatus: string | null;
  /** `recordings[0].media_shortcuts.video_mixed`, or null when the bot recorded no mixed video. */
  readonly mixedVideo: {
    /** `status.code` (`processing`, `done`, `failed`, `deleted`, ...), lower-cased, or null. */
    readonly status: string | null;
    /** `data.download_url` when it is an https URL, else null. */
    readonly downloadUrl: string | null;
  } | null;
}

/** One entry of a bot's status history, without Recall's free-text `message`. */
export interface RecallBotStatusChange {
  readonly code: string;
  readonly subCode: string | null;
  readonly createdAt: string;
}

/**
 * The parsed Bot (S01 plan R18): a closed shape that drops `meeting_url`, `recordings`,
 * `recording_config`, `output_media` and every other field we do not need.
 */
export interface RecallBot {
  readonly id: string;
  readonly joinAt: string | null;
  /** Oldest first, at most the last 50. */
  readonly statusChanges: ReadonlyArray<RecallBotStatusChange>;
  /** The code of the newest kept status change, or null when there is none. */
  readonly latestStatus: string | null;
  /** At most 16 string entries. */
  readonly metadata: Readonly<Record<string, string>>;
}
