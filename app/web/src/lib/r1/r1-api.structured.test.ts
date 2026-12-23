/**
 * S9 (structured Lexy bots, web runtime): the status reader keeps the structured format.
 *
 * Written by the independent test writer from design v3 (3.5 `R1_STRUCTURED_FORMAT`, 7.6
 * "lib/r1/r1-api.ts parses includes_role_play and interview_mode (M16)") and the API contract
 * (`/api/r1/status` `format.interview_mode: 'structured_v1'`), without the builder's code.
 *
 *   - A structured status keeps `interview_mode` and `includes_role_play: false` in `format`, with
 *     its length and the role name: they are not dropped.
 *   - A role-play status reads exactly as it does today (the reader keeps a legacy format exactly as
 *     it was, as it already does for the staged role-play).
 *
 * The structured fields are read loosely (`format` as a record), so this file depends on no type the
 * builder adds.
 */
import { describe, expect, it } from 'vitest';
// ── The reader under test (exists today; design 7.6) ──
import { parseStatus, r1InterviewMinutes } from './r1-api';

/** `POST /api/r1/status` for a role-play round, wire names, as today's API sends it. */
const ROLEPLAY = {
  round_status: 'invited',
  expires_at: '2027-01-10T11:00:00.000Z',
  availability: 'open',
  attempts_allowed: 2,
  attempts_remaining: 2,
  starts_remaining: 3,
  consent: { state: 'required', template_version: 'r1-2026-10' },
  live_attempt: false,
  can_start: false,
  role_title: 'Sales Program Advisor',
  format: { duration_minutes: 30, camera_required: true, microphone_required: true, interviewer: 'ai', includes_role_play: true },
};

/** The same answer for a structured round (3.5). */
const STRUCTURED = {
  ...ROLEPLAY,
  role_title: 'Applied AI Engineer',
  format: {
    duration_minutes: 25,
    camera_required: true,
    microphone_required: true,
    interviewer: 'ai',
    includes_role_play: false,
    interview_mode: 'structured_v1',
  },
};

const formatOf = (body: unknown): Record<string, unknown> => parseStatus(body).format as unknown as Record<string, unknown>;

describe('the status reader and the structured format', () => {
  it('keeps interview_mode and includes_role_play of a structured interview', () => {
    const format = formatOf(STRUCTURED);
    expect(format.interview_mode).toBe('structured_v1');
    expect(format.includes_role_play).toBe(false);
    expect(format.duration_minutes).toBe(25);
  });

  it('keeps the role name and the length a structured interview prints', () => {
    const status = parseStatus(STRUCTURED);
    expect(status.role_title).toBe('Applied AI Engineer');
    expect(r1InterviewMinutes(status)).toBe(25);
  });

  it('reads a role-play status exactly as today', () => {
    expect(parseStatus(ROLEPLAY)).toEqual({
      state: 'invited',
      attempts_left: 2,
      attempts_allowed: 2,
      starts_left: 3,
      can_start: false,
      live_attempt: false,
      consent_state: 'required',
      role_title: 'Sales Program Advisor',
      format: { duration_minutes: 30 },
      availability: 'open',
      audience: 'candidate',
      channel: 'browser',
    });
    expect(r1InterviewMinutes(parseStatus(ROLEPLAY))).toBe(30);
  });

  it('reads a staged role-play status exactly as today', () => {
    const staged = { ...ROLEPLAY, format: { ...ROLEPLAY.format, duration_minutes: 35, roleplay_minutes: 25, roleplay_mode: 'staged_v1' } };
    expect(parseStatus(staged).format).toEqual({ duration_minutes: 35, roleplay_minutes: 25, roleplay_mode: 'staged_v1' });
  });

  it('reads a role-play status that names no format exactly as today', () => {
    const { format: _dropped, ...bare } = ROLEPLAY;
    expect(parseStatus(bare).format).toEqual({ duration_minutes: null });
    expect(r1InterviewMinutes(parseStatus(bare))).toBe(30);
  });

  it('never marks a role-play status as structured', () => {
    expect(formatOf(ROLEPLAY).interview_mode).toBeUndefined();
    expect(formatOf({ ...ROLEPLAY, format: { ...ROLEPLAY.format, interview_mode: 7 } }).interview_mode).toBeUndefined();
  });
});
