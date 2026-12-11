/**
 * M044 test fixtures: the integrity rule settings as the API's code defaults (contracts §7) plus
 * `calibrating`, for the rule-settings lib and the R1 settings page tests; and attempt health as the
 * staff read sends it (contracts 9.1 and R32), for the Integrity tab tests.
 */
import type { R1IntegrityRuleId } from '../lib/r1-integrity';

export const DEFAULT_RULES: Record<R1IntegrityRuleId, Record<string, unknown>> = {
  face_absent: { enabled: true, engine: 'pb', action: 'record_and_speak', speak_after_s: 0, max_per_interview: 2, cooldown_s: 180, visible_to_reviewers: true, thresholds: { absent_s: 5, min_frame_coverage: 0.7, absent_ratio: 0.9 }, calibrating: true },
  faces_multiple: { enabled: true, engine: 'pb', action: 'record_and_speak', speak_after_s: 0, max_per_interview: 2, cooldown_s: 180, visible_to_reviewers: true, thresholds: { min_conf: 0.6, min_height_ratio: 0.06, hits: 5, window: 6 }, calibrating: true },
  still_face_in_view: { enabled: true, engine: 'pb', action: 'record', speak_after_s: 0, max_per_interview: 1, cooldown_s: 600, visible_to_reviewers: true, thresholds: { still_s: 60 }, calibrating: true },
  head_turned_while_speaking: { enabled: true, engine: 'pb', action: 'record', speak_after_s: 0, max_per_interview: 2, cooldown_s: 300, visible_to_reviewers: true, thresholds: { yaw_deg: 30, pitch_deg: 25, min_speech_s: 10, min_turned_s: 8, min_ratio: 0.6 }, calibrating: true },
  eyes_away_while_speaking: { enabled: true, engine: 'pb', action: 'record', speak_after_s: 0, max_per_interview: 2, cooldown_s: 300, visible_to_reviewers: false, thresholds: { h_offset: 0.15, v_offset: 0.12, min_away_s: 8, min_ratio: 0.5, max_head_deg: 20, min_eye_px: 20 }, calibrating: true },
  speech_without_lip_movement: { enabled: true, engine: 'pb', action: 'record', speak_after_s: 0, max_per_interview: 1, cooldown_s: 600, visible_to_reviewers: false, thresholds: { min_speech_s: 6, max_lip_ratio: 0.25, min_face_px: 90 }, calibrating: true },
  voice_mismatch: { enabled: true, engine: 'pb', action: 'record', speak_after_s: 0, max_per_interview: 1, cooldown_s: 600, visible_to_reviewers: true, thresholds: { sim: 0.3, bad: 8, window: 10, clear: 6 }, calibrating: true },
  face_mismatch: { enabled: true, engine: 'pb', action: 'record', speak_after_s: 0, max_per_interview: 1, cooldown_s: 600, visible_to_reviewers: true, thresholds: { sim: 0.3, bad: 4 }, calibrating: true },
  identity_after_rejoin: { enabled: true, engine: 'pb', action: 'record', speak_after_s: 0, max_per_interview: 1, cooldown_s: 600, visible_to_reviewers: true, thresholds: { face_wait_s: 30, voice_speech_s: 15 }, calibrating: true },
  candidate_unclear: { enabled: true, engine: 'events', action: 'record', speak_after_s: 0, max_per_interview: 0, cooldown_s: 0, visible_to_reviewers: true, thresholds: {}, calibrating: true },
  participant_joined: { enabled: true, engine: 'events', action: 'record', speak_after_s: 0, max_per_interview: 1, cooldown_s: 600, visible_to_reviewers: true, thresholds: {}, calibrating: true },
  other_participant_speech: { enabled: true, engine: 'pb', action: 'record', speak_after_s: 0, max_per_interview: 1, cooldown_s: 600, visible_to_reviewers: true, thresholds: { min_speech_s: 5, window_s: 60, quiet_s: 30 }, calibrating: true },
};

/**
 * R32: `health` of an attempt the API made a bot for and no watcher health ever arrived for. The status
 * is the closed word `never_connected`; the API has no counters to report, so the rest is null (the R30
 * extras included). Spread over it what a case needs (an API may also send zeros, or `post_call`).
 */
export const NEVER_CONNECTED_HEALTH: Readonly<Record<string, unknown>> = {
  status: 'never_connected',
  call_s: null,
  live_watched_s: null,
  post_call: null,
  post_call_video_s: null,
  post_call_audio_s: null,
  face_enrol: null,
  voice_enrol: null,
  cam_src_height_p50: null,
  share_src_height_p50: null,
  stored_height: null,
  prewake: null,
  loop_lag_max_ms: null,
  task_failures: null,
};
