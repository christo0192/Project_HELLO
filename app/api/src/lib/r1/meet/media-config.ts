/**
 * The switch of "microphone and camera required" in a Meet R1 interview (2026-12-04; ON by default,
 * owner 2026-12-05): `R1_MEET_MEDIA_REQUIRED` on the API (and, with the same values, on the voice worker).
 *
 *   unset, blank, `on` (trimmed, any case)    on (below)
 *   `off`                                     the kill switch: nothing changes anywhere, the Recall
 *                                             create body is byte for byte what it was before this
 *                                             feature, the real-time endpoint ignores the four media
 *                                             events (200 `ignored`, no receipt), no media job runs
 *   `observe`                                 a NEW bot asks Recall for the four participant media
 *                                             events (microphone_on/off, webcam_on/off); the API logs
 *                                             one closed line per event of the candidate
 *                                             (`r1_meet_media_event`) and pushes the state into the
 *                                             call's LiveKit room; the worker, set to `observe` too,
 *                                             only logs
 *   on                                        as `observe` on the API; the worker (on) pauses the
 *                                             interview while the candidate's microphone or camera is off
 *   anything else                             OFF (fail safe), plus one closed alert
 *                                             `r1_meet_media_switch_invalid` per read that matters; the
 *                                             value itself is never logged
 *
 * Only bots created after a change subscribe to the events (the subscription is part of the Recall
 * create body); a bot created while the switch was off sends none for its whole call.
 */

/** The alert of a malformed switch value. */
export const R1_MEET_MEDIA_SWITCH_INVALID = 'r1_meet_media_switch_invalid';

export type R1MeetMediaMode = 'off' | 'observe' | 'on';
export type R1MeetMediaSwitch = { readonly mode: R1MeetMediaMode; readonly invalid: boolean };

/** The switch as read now (see the header). Never throws. */
export function r1MeetMediaSwitch(source: NodeJS.ProcessEnv = process.env): R1MeetMediaSwitch {
  try {
    const raw: unknown = source?.R1_MEET_MEDIA_REQUIRED;
    if (raw === undefined || raw === null) return Object.freeze({ mode: 'on', invalid: false });
    if (typeof raw !== 'string') return Object.freeze({ mode: 'off', invalid: true });
    const value = raw.trim().toLowerCase();
    if (value === '' || value === 'on') return Object.freeze({ mode: 'on', invalid: false });
    if (value === 'off') return Object.freeze({ mode: 'off', invalid: false });
    if (value === 'observe') return Object.freeze({ mode: 'observe', invalid: false });
    return Object.freeze({ mode: 'off', invalid: true });
  } catch {
    return Object.freeze({ mode: 'off', invalid: true });
  }
}

/** True when the API subscribes to and handles the media events (`observe` or `on`). */
export function r1MeetMediaActive(source: NodeJS.ProcessEnv = process.env): boolean {
  return r1MeetMediaSwitch(source).mode !== 'off';
}
