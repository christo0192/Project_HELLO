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
