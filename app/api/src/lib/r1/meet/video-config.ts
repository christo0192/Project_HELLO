/**
 * The KILL switch of Meet interview video (owner, 2026-12-02: "ship it as switched on only. i need
 * this feature"): `R1_MEET_VIDEO_ENABLED` on the API.
 *
 *   unset or blank                         ON (the shipped behaviour)
 *   0, false, off, no (trimmed, any case)  OFF: the create-bot body is, byte for byte, the body that
 *                                          shipped before this feature (pinned by r1-meet-recall-bot
 *                                          and r1-meet-bot-flow tests)
 *   1, true, on, yes                       ON
 *   anything else                          OFF, FAIL SAFE: OFF is the proven path. The caller logs one
 *                                          closed alert `r1_meet_video_switch_invalid` per bot create.
 *
 * Read when a bot is CREATED (bot-flow.ts), so turning it off changes only bots created afterwards; a
 * bot that already recorded video is still fetched and deleted at Recall by the recording lane
 * (lib/r1/recording/meet-video.ts), whatever the switch says then.
 *
 * What ON asks Recall for (recall-bot.ts): the mixed MP4 in Recall's active-speaker layout
 * (`speaker_view`, the owner's choice), with the bot's own audio included so HR hears both sides, kept
 * by Recall at most {@link R1_MEET_VIDEO_RECALL_RETENTION_HOURS} hours: the backstop of the early
 * `delete_media` the recording lane sends as soon as our copy is verified. The interview is never lost
 * to the video: a create refused for its body is retried at once without video (bot-flow.ts).
 */

/** Recall's retention of a video bot's media, in hours (owner: 48). */
export const R1_MEET_VIDEO_RECALL_RETENTION_HOURS = 48;

/** The alert of a malformed switch value (one per bot create; the value itself is never logged). */
export const R1_MEET_VIDEO_SWITCH_INVALID = 'r1_meet_video_switch_invalid';

const OFF = new Set(['0', 'false', 'off', 'no']);
const ON = new Set(['1', 'true', 'on', 'yes']);

export type R1MeetVideoSwitch = { readonly enabled: boolean; readonly invalid: boolean };

/** The switch as read now (see the header). Never throws. */
export function r1MeetVideoSwitch(source: NodeJS.ProcessEnv = process.env): R1MeetVideoSwitch {
  const raw: unknown = source?.R1_MEET_VIDEO_ENABLED;
  if (raw === undefined || raw === null) return Object.freeze({ enabled: true, invalid: false });
  if (typeof raw !== 'string') return Object.freeze({ enabled: false, invalid: true });
  const value = raw.trim().toLowerCase();
  if (value === '' || ON.has(value)) return Object.freeze({ enabled: true, invalid: false });
  if (OFF.has(value)) return Object.freeze({ enabled: false, invalid: false });
  return Object.freeze({ enabled: false, invalid: true });
}

/** Whether a bot created now records the mixed Meet video. Never throws. */
export function r1MeetVideoEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return r1MeetVideoSwitch(source).enabled;
}

// ── Who the stored video shows (M044 S01, dark) ─────────────────────────────────────────────────

/**
 * `R1_MEET_VIDEO_SOURCE` on the API (M044 S01): whose picture the mixed MP4 is built from. Read when a
 * bot is CREATED, next to `R1_MEET_VIDEO_ENABLED`, and only matters while video is on.
 *
 *   unset, blank, `speaker` (trimmed, any case)  today's `speaker_view` body, byte for byte
 *   `staff`                                      the candidate body only for a booking an admin marked
 *                                                as a staff trial (`r1_meet_bookings.staff_trial`);
 *                                                every other booking keeps today's body
 *   `candidate`                                  the candidate body for every booking
 *   anything else                                `speaker` (fail safe: today's proven body), plus one
 *                                                closed alert `r1_meet_video_source_invalid` per create
 *
 * The candidate body is today's video body with Recall's `gallery_view_v2` layout (the bot's own
 * picture is never part of it), the screen-share layout of `R1_MEET_SCREENSHARE_LAYOUT`, and Recall's
 * per-participant MP4s (`video_separate_mp4`), deleted at Recall with the rest by `delete_media`.
 */
export const R1_MEET_VIDEO_SOURCE_INVALID = 'r1_meet_video_source_invalid';

export type R1MeetVideoSourceSetting = 'speaker' | 'staff' | 'candidate';
export type R1MeetVideoSourceSwitch = { readonly setting: R1MeetVideoSourceSetting; readonly invalid: boolean };

/** `R1_MEET_VIDEO_SOURCE` as read now (see above). Never throws. */
export function r1MeetVideoSourceSwitch(source: NodeJS.ProcessEnv = process.env): R1MeetVideoSourceSwitch {
  try {
    const raw: unknown = source?.R1_MEET_VIDEO_SOURCE;
    if (raw === undefined || raw === null) return Object.freeze({ setting: 'speaker', invalid: false });
    if (typeof raw !== 'string') return Object.freeze({ setting: 'speaker', invalid: true });
    const value = raw.trim().toLowerCase();
    if (value === '' || value === 'speaker') return Object.freeze({ setting: 'speaker', invalid: false });
    if (value === 'staff' || value === 'candidate') return Object.freeze({ setting: value, invalid: false });
    return Object.freeze({ setting: 'speaker', invalid: true });
  } catch {
    return Object.freeze({ setting: 'speaker', invalid: true });
  }
}

/** What one bot is created with: today's `speaker_view` video, or the candidate-only one. */
export type R1MeetVideoSource = 'speaker' | 'candidate';

/**
 * The source of ONE booking's bot: `candidate` for every booking, `staff` only for a staff-trial
 * booking, otherwise `speaker`. Pure.
 */
export function r1MeetEffectiveVideoSource(setting: R1MeetVideoSourceSetting, staffTrial: boolean): R1MeetVideoSource {
  if (setting === 'candidate') return 'candidate';
  if (setting === 'staff' && staffTrial === true) return 'candidate';
  return 'speaker';
}

/**
 * `R1_MEET_SCREENSHARE_LAYOUT` on the API (M044 S01): where the candidate's camera goes while they
 * share their screen in the candidate body (Recall's `video_mixed_participant_video_when_screenshare`).
 * Read with `R1_MEET_VIDEO_SOURCE`, and only used when the candidate body is sent.
 *
 *   unset, blank, `beside`   beside the shared screen (the default: it never covers the screen)
 *   `overlap`                over a corner of the shared screen (Recall's own default)
 *   anything else            `beside`, plus one closed alert `r1_meet_screenshare_layout_invalid`
 */
export const R1_MEET_SCREENSHARE_LAYOUT_INVALID = 'r1_meet_screenshare_layout_invalid';

export type R1MeetScreenshareLayout = 'beside' | 'overlap';
export type R1MeetScreenshareLayoutSwitch = { readonly layout: R1MeetScreenshareLayout; readonly invalid: boolean };

/** `R1_MEET_SCREENSHARE_LAYOUT` as read now (see above). Never throws. */
export function r1MeetScreenshareLayoutSwitch(source: NodeJS.ProcessEnv = process.env): R1MeetScreenshareLayoutSwitch {
  try {
    const raw: unknown = source?.R1_MEET_SCREENSHARE_LAYOUT;
    if (raw === undefined || raw === null) return Object.freeze({ layout: 'beside', invalid: false });
    if (typeof raw !== 'string') return Object.freeze({ layout: 'beside', invalid: true });
    const value = raw.trim().toLowerCase();
    if (value === '' || value === 'beside') return Object.freeze({ layout: 'beside', invalid: false });
    if (value === 'overlap') return Object.freeze({ layout: 'overlap', invalid: false });
    return Object.freeze({ layout: 'beside', invalid: true });
  } catch {
    return Object.freeze({ layout: 'beside', invalid: true });
  }
}
