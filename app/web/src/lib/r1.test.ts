/**
 * R1 presentation rules: pure functions, so every branch is pinned directly.
 */
import { describe, expect, it } from 'vitest';
import {
  R1_AVAILABILITY_COPY,
  availabilityFixableInSettings,
  attemptsLabel,
  canActOnRound,
  canCancel,
  canGrantRetake,
  canReissue,
  currentMonthStart,
  draftFromSettings,
  formatMinutes,
  isAvailabilityRefusal,
  isLiveRound,
  isMeetRound,
  isReadingStale,
  needsConfirmation,
  openUntilLead,
  parseDashboardMinutes,
  percentOf,
  poolGatesSends,
  r1Ceiling,
  r1ErrorMessage,
  r1FreeMinutes,
  r1RunState,
  r1StatusLabel,
  r1StatusTone,
  r1UsedMinutes,
  readingMonthLabel,
  linkLapsed,
  r1ResultLine,
  r1RoundResultView,
  rebaseDraft,
  sendGate,
  sendGateNotice,
  settingsPatch,
  usageTone,
  validateSettingsDraft,
} from './r1';
import type { R1Round, R1Settings } from './r1-types';

function round(over: Partial<R1Round> = {}): R1Round {
  return {
    id: 'r',
    status: 'invited',
    expires_at: '2026-10-09T10:00:00.000Z',
    attempts_allowed: 2,
    attempts_counted: 0,
    recommendation: null,
    overall: null,
    created_at: '2026-10-06T10:00:00.000Z',
    ...over,
  };
}

const SETTINGS: R1Settings = {
  enabled: true,
  paused: false,
  auto_status_enabled: false,
  monthly_cap_minutes: 4000,
  pause_line_minutes: 4000,
  advance_threshold: 65,
  hold_threshold: 45,
  livekit_target: 'cloud',
  dashboard_minutes: 0,
  dashboard_read_at: null,
};

describe('round state', () => {
  it('treats only invited and in_progress as live', () => {
    expect(isLiveRound({ status: 'invited' })).toBe(true);
    expect(isLiveRound({ status: 'in_progress' })).toBe(true);
    for (const status of ['completed', 'expired', 'cancelled'] as const) {
      expect(isLiveRound({ status })).toBe(false);
    }
  });

  it('allows reissue only before anything has started, and cancel while live', () => {
    expect(canReissue({ status: 'invited' })).toBe(true);
    expect(canReissue({ status: 'in_progress' })).toBe(false);
    expect(canCancel({ status: 'invited' })).toBe(true);
    expect(canCancel({ status: 'in_progress' })).toBe(true);
    expect(canCancel({ status: 'completed' })).toBe(false);
  });

  it('mirrors the server retake rule: completed, one counted attempt, one left', () => {
    expect(canGrantRetake(round({ status: 'completed', attempts_counted: 1 }))).toBe(true);
    expect(canGrantRetake(round({ status: 'completed', attempts_counted: 2 }))).toBe(false);
    expect(canGrantRetake(round({ status: 'completed', attempts_counted: 0 }))).toBe(false);
    expect(
      canGrantRetake(round({ status: 'completed', attempts_counted: 1, attempts_allowed: 1 })),
    ).toBe(false);
    expect(canGrantRetake(round({ status: 'invited', attempts_counted: 1 }))).toBe(false);
  });

  it('gates Send: open, live, or completed (live wins over completed)', () => {
    expect(sendGate([])).toEqual({ kind: 'open' });
    expect(sendGate([round({ status: 'expired' }), round({ status: 'cancelled' })])).toEqual({
      kind: 'open',
    });
    const live = round({ id: 'live', status: 'in_progress' });
    const done = round({ id: 'done', status: 'completed' });
    expect(sendGate([done, live])).toEqual({ kind: 'live', round: live });
    expect(sendGate([round({ status: 'expired' }), done])).toEqual({
      kind: 'completed',
      round: done,
    });
  });

  describe('a round that ended without completing but counted an attempt (one-retake rule)', () => {
    // A granted retake the candidate never took expires with attempts_counted 1; a call
    // cancelled mid-way keeps its counted attempt. The server does not stop a new round,
    // so a second full attempt would get past the "one retake, granted by HR" rule.
    it.each(['expired', 'cancelled'] as const)('offers no Send after a counted %s', (status) => {
      const used = round({ id: 'used', status, attempts_counted: 1 });
      expect(sendGate([used])).toEqual({ kind: 'attempt_used', round: used });
    });

    it('still offers Send for an unused link that expired or was cancelled', () => {
      for (const status of ['expired', 'cancelled'] as const) {
        expect(sendGate([round({ status, attempts_counted: 0 })])).toEqual({ kind: 'open' });
      }
    });

    it('lets a live round (the granted retake itself) and a completed round win', () => {
      const used = round({ id: 'used', status: 'expired', attempts_counted: 1 });
      const retake = round({ id: 'retake', status: 'invited', attempts_counted: 1 });
      const done = round({ id: 'done', status: 'completed', attempts_counted: 1 });
      expect(sendGate([used, retake])).toEqual({ kind: 'live', round: retake });
      expect(sendGate([used, done])).toEqual({ kind: 'completed', round: done });
    });

    it('says why in words, and says nothing when Send is open or a round is live', () => {
      const used = round({ status: 'cancelled', attempts_counted: 1 });
      expect(sendGateNotice({ kind: 'attempt_used', round: used })).toMatch(
        /already used an R1 attempt.*cannot be sent/,
      );
      expect(sendGateNotice({ kind: 'completed', round: used })).toMatch(
        /completed R1.*cannot be sent.*grant it/,
      );
      expect(sendGateNotice({ kind: 'open' })).toBeNull();
      expect(sendGateNotice({ kind: 'live', round: used })).toBeNull();
    });
  });

  describe('who may act on a round (the API’s ownership rule)', () => {
    const mine = round({ created_by: 'user-1' });
    const theirs = round({ created_by: 'user-2' });

    it('lets an admin act on every round', () => {
      expect(canActOnRound(mine, 'admin', 'user-9')).toBe(true);
      expect(canActOnRound(theirs, 'admin', null)).toBe(true);
    });

    it('lets an interviewer act only on a round they created', () => {
      expect(canActOnRound(mine, 'interviewer', 'user-1')).toBe(true);
      expect(canActOnRound(theirs, 'interviewer', 'user-1')).toBe(false);
    });

    it('refuses an interviewer with no known id or a round with no known creator', () => {
      expect(canActOnRound(mine, 'interviewer', null)).toBe(false);
      expect(canActOnRound(round(), 'interviewer', 'user-1')).toBe(false);
    });

    it('never lets a viewer act', () => {
      expect(canActOnRound(mine, 'viewer', 'user-1')).toBe(false);
    });
  });

  it('words attempts truthfully, including a count above the allowance', () => {
    const label = (allowed: number, counted: number) =>
      attemptsLabel({ attempts_allowed: allowed, attempts_counted: counted });
    expect(label(2, 0)).toBe('0 of 2 attempts used');
    expect(label(2, 1)).toBe('1 of 2 attempts used');
    expect(label(1, 3)).toBe('3 of 3 attempts used');
  });

  it('labels statuses and falls back to the raw word for an unknown one', () => {
    expect(r1StatusLabel('invited')).toBe('Link sent');
    expect(r1StatusLabel('in_progress')).toBe('In progress');
    expect(r1StatusLabel('mystery')).toBe('mystery');
    expect(r1StatusTone('invited')).toBe('moving');
    expect(r1StatusTone('in_progress')).toBe('moving');
    expect(r1StatusTone('completed')).toBe('ready');
    expect(r1StatusTone('expired')).toBe('closed');
    expect(r1StatusTone('cancelled')).toBe('closed');
    expect(r1StatusTone('mystery')).toBe('neutral');
  });
});

describe('availability copy', () => {
  it('has a title and detail for every blocked state, and none says "ready"', () => {
    for (const copy of Object.values(R1_AVAILABILITY_COPY)) {
      expect(copy.title.length).toBeGreaterThan(5);
      expect(copy.detail.length).toBeGreaterThan(20);
    }
    expect(Object.keys(R1_AVAILABILITY_COPY).sort()).toEqual([
      'capacity_exhausted',
      'config_invalid',
      'disabled',
      'not_deployed',
      'paused',
      'role_not_configured',
    ]);
  });

  it('tells a not-deployed server apart from the admin switch being off', () => {
    const notDeployed = R1_AVAILABILITY_COPY.not_deployed;
    const disabled = R1_AVAILABILITY_COPY.disabled;
    expect(notDeployed.title).toBe('R1 is not live on this server yet');
    expect(notDeployed.detail).toMatch(/R1 settings cannot change it/);
    // The switched-off copy invites an admin to flip the switch; the other must not.
    expect(disabled.detail).toMatch(/switch R1 on in R1 settings/);
    expect(notDeployed.detail).not.toMatch(/switch R1 on/);
  });

  it('points an admin at settings only for states settings can fix', () => {
    expect(availabilityFixableInSettings('disabled')).toBe(true);
    expect(availabilityFixableInSettings('paused')).toBe(true);
    expect(availabilityFixableInSettings('capacity_exhausted')).toBe(true);
    expect(availabilityFixableInSettings('role_not_configured')).toBe(false);
    expect(availabilityFixableInSettings('config_invalid')).toBe(false);
    expect(availabilityFixableInSettings('not_deployed')).toBe(false);
    expect(availabilityFixableInSettings('ready')).toBe(false);
  });
});

describe('API refusals in words', () => {
  it('maps known send codes and never echoes a code it does not know', () => {
    expect(r1ErrorMessage('india_location_attestation_required', 'send')).toMatch(/India/);
    expect(r1ErrorMessage('round_active', 'send')).toMatch(/already out/);
    expect(r1ErrorMessage('r1_capacity_exhausted', 'send')).toMatch(/allowance/);
    const unknown = r1ErrorMessage('zzz_unknown_code', 'send');
    expect(unknown).toMatch(/could not be sent/);
    expect(unknown).not.toContain('zzz_unknown_code');
  });

  it('maps round codes, with a different fallback from send', () => {
    expect(r1ErrorMessage('retake_not_allowed', 'round')).toMatch(/once/);
    expect(r1ErrorMessage('round_transition_conflict', 'round')).toMatch(/refreshed/);
    expect(r1ErrorMessage('', 'round')).toMatch(/could not be made/);
    expect(r1ErrorMessage('', 'send')).toMatch(/could not be sent/);
  });

  it('does not offer a send-only explanation for a round action', () => {
    expect(r1ErrorMessage('phone_engagement_active', 'round')).toMatch(/could not be made/);
  });

  it('recognises the refusals that mean availability is stale', () => {
    for (const code of [
      'r1_disabled',
      'r1_paused',
      'r1_capacity_exhausted',
      'r1_role_not_configured',
      'role_not_configured',
    ]) {
      expect(isAvailabilityRefusal(code)).toBe(true);
    }
    expect(isAvailabilityRefusal('round_active')).toBe(false);
    expect(isAvailabilityRefusal('')).toBe(false);
  });
});

describe('settings draft', () => {
  it('round-trips the saved values as the strings a form holds', () => {
    expect(draftFromSettings(SETTINGS)).toEqual({
      enabled: true,
      paused: false,
      auto_status_enabled: false,
      monthly_cap_minutes: '4000',
      pause_line_minutes: '4000',
      advance_threshold: '65',
      hold_threshold: '45',
      // 0131: an older API sends no column, which reads as the single slot it means.
      max_concurrent_sessions: '1',
    });
    expect(draftFromSettings({ ...SETTINGS, max_concurrent_sessions: 7 }).max_concurrent_sessions)
      .toBe('7');
  });

  describe('max_concurrent_sessions (0131): interviews at the same time', () => {
    const POOLED = { ...SETTINGS, livekit_target: 'r1' as const, max_concurrent_sessions: 2, browser_worker_pool_size: 5 };

    it.each(['1', '2', '15', ' 10 '])('accepts %j', (value) => {
      expect(validateSettingsDraft({ ...draftFromSettings(SETTINGS), max_concurrent_sessions: value })).toEqual({});
    });

    it.each(['', '0', '16', '26', '-1', '2.5', '1e1', 'abc', '100'])('rejects %j with the range', (value) => {
      const errors = validateSettingsDraft({ ...draftFromSettings(SETTINGS), max_concurrent_sessions: value });
      expect(errors.max_concurrent_sessions).toBe('Enter a whole number from 1 to 15.');
    });

    it('refuses a raise past the machines the server reported, before any request', () => {
      const errors = validateSettingsDraft({ ...draftFromSettings(POOLED), max_concurrent_sessions: '6' }, POOLED);
      expect(errors.max_concurrent_sessions).toBe(
        'Only 5 interview machines are registered, so R1 can run at most 5 interviews at a time.',
      );
      expect(validateSettingsDraft({ ...draftFromSettings(POOLED), max_concurrent_sessions: '5' }, POOLED)).toEqual({});
      const one = { ...POOLED, browser_worker_pool_size: 1 };
      expect(validateSettingsDraft({ ...draftFromSettings(one), max_concurrent_sessions: '3' }, one).max_concurrent_sessions)
        .toBe('Only 1 interview machine is registered, so R1 runs one interview at a time.');
      const none = { ...POOLED, browser_worker_pool_size: 0 };
      expect(validateSettingsDraft({ ...draftFromSettings(none), max_concurrent_sessions: '3' }, none).max_concurrent_sessions)
        .toBe('No interview machines are registered, so R1 runs one interview at a time.');
    });

    it('never blocks 1, an unchanged value over a shrunken pool, or an unknown pool (the server checks)', () => {
      const shrunk = { ...POOLED, max_concurrent_sessions: 4, browser_worker_pool_size: 2 };
      expect(validateSettingsDraft({ ...draftFromSettings(shrunk), paused: true }, shrunk)).toEqual({});
      expect(validateSettingsDraft({ ...draftFromSettings(shrunk), max_concurrent_sessions: '1' }, shrunk)).toEqual({});
      for (const pool of [null, undefined]) {
        const unknown = { ...POOLED, browser_worker_pool_size: pool };
        expect(validateSettingsDraft({ ...draftFromSettings(unknown), max_concurrent_sessions: '12' }, unknown)).toEqual({});
      }
    });

    it('sends the limit only when it changed, as a number, and never for an older API', () => {
      expect(settingsPatch({ ...draftFromSettings(POOLED), max_concurrent_sessions: ' 4 ' }, POOLED))
        .toEqual({ max_concurrent_sessions: 4 });
      expect(settingsPatch(draftFromSettings(POOLED), POOLED)).toEqual({});
      // No column on the saved row: the draft reads '1' and nothing is sent.
      expect(settingsPatch(draftFromSettings(SETTINGS), SETTINGS)).toEqual({});
      expect(settingsPatch({ ...draftFromSettings(SETTINGS), max_concurrent_sessions: '3' }, SETTINGS))
        .toEqual({ max_concurrent_sessions: 3 });
      expect(settingsPatch({ ...draftFromSettings(POOLED), max_concurrent_sessions: '0' }, POOLED)).toEqual({});
    });

    it('asks before RAISING the limit, never before lowering it', () => {
      expect(needsConfirmation({ max_concurrent_sessions: 5 }, POOLED)).toEqual([
        'let up to 5 R1 interviews run at the same time (now 2), each on its own interview machine',
      ]);
      expect(needsConfirmation({ max_concurrent_sessions: 1 }, POOLED)).toEqual([]);
      expect(needsConfirmation({ max_concurrent_sessions: 2 }, POOLED)).toEqual([]);
      // Without the saved row any limit above 1 is a raise.
      expect(needsConfirmation({ max_concurrent_sessions: 2 })[0]).toMatch(/up to 2 R1 interviews/);
      expect(needsConfirmation({ max_concurrent_sessions: 1 })).toEqual([]);
    });
  });

  it('accepts valid values', () => {
    expect(validateSettingsDraft(draftFromSettings(SETTINGS))).toEqual({});
    const edge = {
      ...draftFromSettings(SETTINGS),
      advance_threshold: '100',
      hold_threshold: '0',
      monthly_cap_minutes: '1',
    };
    expect(validateSettingsDraft(edge)).toEqual({});
    const equal = { ...draftFromSettings(SETTINGS), advance_threshold: '50', hold_threshold: '50' };
    expect(validateSettingsDraft(equal)).toEqual({});
    const decimals = { ...draftFromSettings(SETTINGS), advance_threshold: '64.25' };
    expect(validateSettingsDraft(decimals)).toEqual({});
  });

  it.each([
    ['monthly_cap_minutes', ''],
    ['monthly_cap_minutes', '0'],
    ['monthly_cap_minutes', '-5'],
    ['monthly_cap_minutes', '1.5'],
    ['monthly_cap_minutes', '4e3'],
    ['monthly_cap_minutes', '4,000'],
    ['pause_line_minutes', 'abc'],
    ['advance_threshold', '101'],
    ['advance_threshold', '-1'],
    ['advance_threshold', '65.123'],
    ['hold_threshold', ''],
    ['hold_threshold', '1e1'],
  ])('rejects %s = %j', (key, value) => {
    const errors = validateSettingsDraft({ ...draftFromSettings(SETTINGS), [key]: value });
    expect(errors[key as keyof typeof errors]).toBeTruthy();
  });

  it('rejects a Borderline score above the Select score, naming the hold_threshold field', () => {
    const errors = validateSettingsDraft({
      ...draftFromSettings(SETTINGS),
      advance_threshold: '40',
      hold_threshold: '45',
    });
    expect(errors.hold_threshold).toBe('The Borderline score cannot be above the Select score.');
    expect(errors.advance_threshold).toBeUndefined();
  });

  it('builds a patch of only what changed, as numbers', () => {
    const draft = {
      ...draftFromSettings(SETTINGS),
      paused: true,
      monthly_cap_minutes: ' 3000 ',
      hold_threshold: '50.5',
    };
    expect(settingsPatch(draft, SETTINGS)).toEqual({
      paused: true,
      monthly_cap_minutes: 3000,
      hold_threshold: 50.5,
    });
    expect(settingsPatch(draftFromSettings(SETTINGS), SETTINGS)).toEqual({});
  });

  it('compares against numeric strings the database may return', () => {
    const saved = { ...SETTINGS, advance_threshold: '65.00' as unknown as number };
    expect(settingsPatch(draftFromSettings(saved), saved)).toEqual({});
  });

  it('returns an empty patch for an invalid draft rather than a partial one', () => {
    const draft = { ...draftFromSettings(SETTINGS), paused: true, monthly_cap_minutes: 'x' };
    expect(settingsPatch(draft, SETTINGS)).toEqual({});
  });

  it('asks for confirmation exactly when behaviour that matters changes', () => {
    expect(needsConfirmation({})).toEqual([]);
    expect(needsConfirmation({ monthly_cap_minutes: 10, paused: true })).toEqual([]);
    expect(needsConfirmation({ enabled: true })[0]).toMatch(/switch R1 on/);
    expect(needsConfirmation({ enabled: false })[0]).toMatch(/switch R1 off/);
    // 0156: the switch sets the R1 interview's own status and says it never changes the candidate's.
    expect(needsConfirmation({ auto_status_enabled: true })[0]).toMatch(/set its own interview status/);
    expect(needsConfirmation({ auto_status_enabled: true })[0]).toMatch(/never changes the candidate’s screening status/);
    expect(needsConfirmation({ auto_status_enabled: false })[0]).toMatch(/stop R1 setting its own interview status/);
    expect(needsConfirmation({ enabled: true, auto_status_enabled: true })).toHaveLength(2);
  });

  it('asks before RESUMING R1 (the step after a deploy-safety pause), never before pausing', () => {
    expect(needsConfirmation({ paused: false })[0]).toMatch(/resume R1/);
    expect(needsConfirmation({ paused: true })).toEqual([]);
  });

  describe('rebaseDraft: a saved row that changed under the form', () => {
    const base = draftFromSettings(SETTINGS);

    it('follows the server on every field the person has not touched', () => {
      // Another admin paused R1 and moved the cap; this person edited nothing.
      const next = { ...SETTINGS, paused: true, monthly_cap_minutes: 3000 };
      expect(rebaseDraft(base, SETTINGS, next)).toEqual(draftFromSettings(next));
    });

    it('keeps a field the person edited, and still follows the rest', () => {
      const edited = { ...base, advance_threshold: '70' };
      const next = { ...SETTINGS, paused: true, advance_threshold: 80 };
      expect(rebaseDraft(edited, SETTINGS, next)).toEqual({
        ...draftFromSettings(next),
        advance_threshold: '70',
      });
    });

    it('leaves nothing dirty after an unrelated change, so no stale value can be re-sent', () => {
      const next = { ...SETTINGS, paused: true };
      const rebased = rebaseDraft(base, SETTINGS, next);
      expect(settingsPatch(rebased, next)).toEqual({});
    });

    it('sends only the person’s own edit afterwards, never the other admin’s field', () => {
      const edited = { ...base, hold_threshold: '40' };
      const next = { ...SETTINGS, paused: true };
      const rebased = rebaseDraft(edited, SETTINGS, next);
      expect(settingsPatch(rebased, next)).toEqual({ hold_threshold: 40 });
    });

    it('treats typing the old saved value back as untouched', () => {
      // Typing the old value back is indistinguishable from not touching the field.
      const next = { ...SETTINGS, monthly_cap_minutes: 2500 };
      const retyped = { ...base, monthly_cap_minutes: '4000' };
      expect(rebaseDraft(retyped, SETTINGS, next).monthly_cap_minutes).toBe('2500');
    });
  });

  it('parses a dashboard reading strictly', () => {
    expect(parseDashboardMinutes('1234')).toBe(1234);
    expect(parseDashboardMinutes(' 1234.5 ')).toBe(1234.5);
    expect(parseDashboardMinutes('0')).toBe(0);
    for (const bad of ['', 'abc', '-1', '1.234', '1,234', '1e3', '123456789']) {
      expect(parseDashboardMinutes(bad)).toBeNull();
    }
  });
});

describe('run state', () => {
  const runtime = { enabled: true, status: 'enabled' as const };

  it('is On only when both switches agree and R1 is not paused', () => {
    expect(r1RunState(SETTINGS, runtime)).toMatchObject({ label: 'On', tone: 'success' });
  });

  it('puts a configuration error ahead of everything else', () => {
    const invalid = { enabled: false, status: 'invalid' as const, reason: 'bad' };
    expect(r1RunState({ ...SETTINGS, paused: true }, invalid)).toMatchObject({
      label: 'Configuration error',
      tone: 'danger',
    });
  });

  it('says Off at the API when only the database switch is on', () => {
    const off = { enabled: false, status: 'disabled' as const };
    const state = r1RunState(SETTINGS, off);
    expect(state.label).toBe('Off at the API');
    expect(state.detail).toMatch(/R1_ENABLED/);
  });

  it('says Off, then Paused, from the database switches', () => {
    expect(r1RunState({ ...SETTINGS, enabled: false }, runtime).label).toBe('Off');
    expect(r1RunState({ ...SETTINGS, paused: true }, runtime).label).toBe('Paused');
    expect(r1RunState({ ...SETTINGS, enabled: false, paused: true }, runtime).label).toBe('Off');
  });

  it('copes with an API that did not report its runtime status', () => {
    expect(r1RunState(SETTINGS, undefined).label).toBe('On');
  });

  it('reports the automatic-status switch in the detail', () => {
    expect(r1RunState(SETTINGS, runtime).detail).toMatch(/off/);
    expect(r1RunState({ ...SETTINGS, auto_status_enabled: true }, runtime).detail).toMatch(/on/);
  });
});

describe('usage figures', () => {
  // The capacity figures are the API's (the 0119 snapshot Send also uses); this module only
  // shows them. committed_minutes is R1's own committed minutes, including the held links, and
  // the monthly cap is the R1 allocation it is held against.
  const usage = {
    monthly_cap_minutes: 1100,
    pause_line_minutes: 4000,
    minutes_reserved: 55,
    committed_minutes: 110,
  };

  it('takes the monthly cap, the R1 allocation, as the ceiling whatever the pause line is', () => {
    expect(r1Ceiling(usage)).toBe(1100);
    // The pause line belongs to the shared Cloud pool, so it never lowers R1's ceiling.
    const lowLine = { ...usage, pause_line_minutes: 500 };
    expect(r1Ceiling(lowLine)).toBe(1100);
    const highCap = { ...usage, monthly_cap_minutes: 4000, pause_line_minutes: 3500 };
    expect(r1Ceiling(highCap)).toBe(4000);
  });

  it('leaves free what R1’s own use and held links have not claimed', () => {
    expect(r1FreeMinutes(usage)).toBe(1100 - 110);
  });

  it('never reports negative free minutes when R1 is past its allocation', () => {
    expect(r1FreeMinutes({ ...usage, committed_minutes: 1200 })).toBe(0);
  });

  it('separates R1’s own use from the held links inside the committed minutes', () => {
    expect(r1UsedMinutes(usage)).toBe(55);
    expect(r1UsedMinutes({ ...usage, committed_minutes: 20 })).toBe(0);
  });

  it('does not charge the allocation for a full Cloud pool (production, Mode A)', () => {
    // The pool is far past the pause line (phone and a stuck legacy session), R1 used 0 and holds
    // 55: the committed minutes are R1's alone, so 1,045 of the 1,100 are still free.
    const figures = { ...usage, committed_minutes: 55 };
    expect(r1UsedMinutes(figures)).toBe(0);
    expect(r1FreeMinutes(figures)).toBe(1045);
  });

  it('reads the pause line as gating only on the cloud target', () => {
    expect(poolGatesSends({ pool_check_applies: true })).toBe(true);
    expect(poolGatesSends({ pool_check_applies: false })).toBe(false);
    // An older API says nothing: keep the cautious reading.
    expect(poolGatesSends({})).toBe(true);
  });

  it('bands the pool at 60 and 75 percent, and a rate is never crimson or underway', () => {
    expect(usageTone(null)).toBe('neutral');
    expect(usageTone(0)).toBe('success');
    expect(usageTone(59)).toBe('success');
    expect(usageTone(60)).toBe('neutral');
    expect(usageTone(74)).toBe('neutral');
    expect(usageTone(75)).toBe('warning');
    expect(usageTone(89)).toBe('warning');
    expect(usageTone(90)).toBe('warning');
    expect(usageTone(250)).toBe('warning');
  });

  it('computes a percentage only against a real whole', () => {
    expect(percentOf(50, 200)).toBe(25);
    expect(percentOf(1, 3)).toBe(33);
    expect(percentOf(300, 200)).toBe(150);
    expect(percentOf(5, 0)).toBeNull();
    expect(percentOf(5, -1)).toBeNull();
    expect(percentOf(Number.NaN, 10)).toBeNull();
  });

  it('formats minutes as whole numbers', () => {
    expect(formatMinutes(1234.6)).toBe('1,235');
    expect(formatMinutes(0)).toBe('0');
  });
});

describe('a dashboard reading from an earlier month', () => {
  // The capacity guard adds the reading in every month until a new one is recorded.
  it('is stale when it was read in an earlier UTC month than the API’s current one', () => {
    expect(isReadingStale('2026-09-30T23:59:00.000Z', '2026-10-01')).toBe(true);
    expect(isReadingStale('2025-12-15T10:00:00.000Z', '2026-01-01')).toBe(true);
  });

  it('is current when read this month, whatever the day', () => {
    expect(isReadingStale('2026-10-01T00:00:00.000Z', '2026-10-01')).toBe(false);
    expect(isReadingStale('2026-10-31T23:59:59.000Z', '2026-10-01')).toBe(false);
  });

  it('reads the UTC month of an offset timestamp, as PostgREST may return it', () => {
    // 1 Oct 02:00 at +05:30 is 30 Sep 20:30 UTC: September.
    expect(isReadingStale('2026-10-01T02:00:00+05:30', '2026-10-01')).toBe(true);
  });

  it('is not stale with no reading, or one that cannot be read', () => {
    expect(isReadingStale(null, '2026-10-01')).toBe(false);
    expect(isReadingStale('not a date', '2026-10-01')).toBe(false);
  });

  it('is not stale when the reading is in a later month than the clock says (skew)', () => {
    expect(isReadingStale('2026-11-01T00:00:00.000Z', '2026-10-01')).toBe(false);
  });

  it('names the API’s month the way the API does, and the reading’s month in words', () => {
    expect(currentMonthStart(new Date('2026-10-07T12:00:00.000Z'))).toBe('2026-10-01');
    expect(currentMonthStart(new Date('2026-12-31T23:59:59.000Z'))).toBe('2026-12-01');
    expect(readingMonthLabel('2026-09-30T20:00:00.000Z')).toBe('September 2026');
  });
});

describe('linkLapsed', () => {
  const at = Date.parse('2026-11-04T00:00:00.000Z');
  const round = (status: R1Round['status'], expires_at: string | null = '2026-11-04T00:00:00.000Z') => ({ status, expires_at });

  it('is the expiry passing on a round whose link could still be used', () => {
    expect(linkLapsed(round('invited'), at - 1)).toBe(false);
    expect(linkLapsed(round('invited'), at)).toBe(true);
    expect(linkLapsed(round('in_progress'), at + 1)).toBe(true);
  });

  it('has nothing to say about a round that has ended, or one with no expiry', () => {
    expect(linkLapsed(round('completed'), at + 1)).toBe(false);
    expect(linkLapsed(round('cancelled'), at + 1)).toBe(false);
    expect(linkLapsed(round('invited', null), at + 1)).toBe(false);
  });
});

describe('r1ResultLine', () => {
  const round = (over: Partial<R1Round>): R1Round => ({
    id: 'round-1', status: 'completed', expires_at: '2026-11-04T00:00:00.000Z', attempts_allowed: 2, attempts_counted: 1,
    recommendation: null, overall: null, created_at: '2026-11-01T00:00:00.000Z', ...over,
  });

  it('names the pipeline, the verdict, a whole figure and the AI', () => {
    expect(r1ResultLine([round({ recommendation: 'hold', overall: 57.6 })])).toBe('R1 role-play: Borderline 58 (AI)');
  });

  it('adds the R1 interview’s own status when it is a decision (0156), said as R1’s', () => {
    expect(r1ResultLine([round({ recommendation: 'advance', overall: 80, status_write: 'advanced' })]))
      .toBe('R1 role-play: Select 80 (AI) · R1 status: Selected');
    expect(r1ResultLine([round({ recommendation: 'reject', overall: 30, status_write: 'rejected' })]))
      .toBe('R1 role-play: Reject 30 (AI) · R1 status: Rejected');
    expect(r1ResultLine([round({ recommendation: 'reject', overall: 30, status_write: 'pending_reject', pending_reject_until: '2026-12-04T10:00:00.000Z' })]))
      .toMatch(/^R1 role-play: Reject 30 \(AI\) · R1 status: Reject pending until /);
    // Borderline would only repeat the verdict; a not-applied record (auto-status off) adds nothing.
    expect(r1ResultLine([round({ recommendation: 'hold', overall: 58, status_write: 'hold_flag' })])).toBe('R1 role-play: Borderline 58 (AI)');
    expect(r1ResultLine([round({ recommendation: 'advance', overall: 80, status_write: 'flag_off' })])).toBe('R1 role-play: Select 80 (AI)');
  });

  it('leaves the figure out when the round has none', () => {
    expect(r1ResultLine([round({ recommendation: 'reject' })])).toBe('R1 role-play: Reject (AI)');
  });

  it('prints no figure the checks refused: a score with no recommendation is not a result', () => {
    expect(r1ResultLine([round({ overall: 42, status_write: 'human_review' })])).toBeNull();
  });

  it('does not read a staff dry run as the candidate’s result', () => {
    expect(r1ResultLine([round({ recommendation: 'reject', overall: 30, is_staff_dry_run: true })])).toBeNull();
    expect(r1ResultLine([
      round({ id: 'dry', recommendation: 'reject', overall: 30, is_staff_dry_run: true }),
      round({ id: 'real', recommendation: 'hold', overall: 58, is_staff_dry_run: false }),
    ])).toBe('R1 role-play: Borderline 58 (AI)');
  });

  it('takes the newest round with a result', () => {
    expect(r1ResultLine([round({ id: 'new' }), round({ id: 'old', recommendation: 'advance', overall: 80 })])).toBe('R1 role-play: Select 80 (AI)');
  });

  it('has no line with no result, or a withheld one', () => {
    expect(r1ResultLine([])).toBeNull();
    expect(r1ResultLine([round({})])).toBeNull();
    expect(r1ResultLine([round({ recommendation: 'hold', overall: 58, scores_withheld: true })])).toBeNull();
  });
});

describe('a round held over Google Meet', () => {
  it('is one only when the channel is exactly meet', () => {
    expect(isMeetRound({ channel: 'meet' })).toBe(true);
    expect(isMeetRound({ channel: 'browser' })).toBe(false);
    expect(isMeetRound({ channel: null })).toBe(false);
    expect(isMeetRound({})).toBe(false);
    expect(isMeetRound(round())).toBe(false);
    // A value a newer API might send that this page does not know reads as a browser round.
    expect(isMeetRound({ channel: 'Meet' })).toBe(false);
    expect(isMeetRound({ channel: 'zoom' })).toBe(false);
  });

  it('is never offered a reissue, because it has no link and the database refuses one', () => {
    expect(canReissue({ status: 'invited', channel: 'meet' })).toBe(false);
    expect(canReissue({ status: 'in_progress', channel: 'meet' })).toBe(false);
    for (const channel of ['browser', null, undefined] as const) {
      expect(canReissue({ status: 'invited', channel })).toBe(true);
    }
  });

  it('can still be cancelled while live, and granted its retake', () => {
    expect(canCancel({ status: 'invited' })).toBe(true);
    expect(canCancel(round({ status: 'in_progress', channel: 'meet' }))).toBe(true);
    expect(canGrantRetake(round({ status: 'completed', attempts_counted: 1, channel: 'meet' }))).toBe(true);
  });

  it('says it is open until its expiry, where a browser round says its link is valid', () => {
    expect(openUntilLead({ channel: 'meet' })).toBe('Open until');
    expect(openUntilLead({ channel: 'browser' })).toBe('Link valid until');
    expect(openUntilLead({ channel: null })).toBe('Link valid until');
    expect(openUntilLead({})).toBe('Link valid until');
    expect(openUntilLead(round())).toBe('Link valid until');
  });
});

describe('r1RoundResultView and the header line: the verdict always shows (owner 2026-11-26 / 2026-12-02)', () => {
  const result = (over: Partial<NonNullable<R1Round['result']>> = {}): NonNullable<R1Round['result']> => ({
    state: 'verdict', recommendation: 'reject', overall: 40, source: 'stored', has_warnings: true, qualifying_turns: 25, min_turns: 8, ...over,
  });
  it('an older round whose verdict a failed check withheld shows it, with warnings, in the header', () => {
    const older = round({ status: 'completed', recommendation: null, overall: 40, result: result() });
    expect(r1RoundResultView(older)).toEqual({ recommendation: 'reject', overall: 40, hasWarnings: true, notEnoughRoleplay: false });
    expect(r1ResultLine([older])).toBe('R1 role-play: Reject 40 (AI, with warnings)');
  });
  it('a clean verdict reads as before; too little role-play has no verdict and no header line', () => {
    const clean = round({ status: 'completed', recommendation: 'hold', overall: 58, result: result({ recommendation: 'hold', overall: 58, source: 'decided', has_warnings: false }) });
    expect(r1ResultLine([clean])).toBe('R1 role-play: Borderline 58 (AI)');
    const short = round({ status: 'completed', recommendation: null, overall: 42,
      result: result({ state: 'not_enough_roleplay', recommendation: null, overall: null, source: null, has_warnings: false, qualifying_turns: 3 }) });
    expect(r1RoundResultView(short)).toEqual({ recommendation: null, overall: null, hasWarnings: false, notEnoughRoleplay: true });
    expect(r1ResultLine([short])).toBeNull();
  });
  it('an older API with no result reads the round itself', () => {
    expect(r1RoundResultView(round({ recommendation: 'advance', overall: 70 }))).toEqual({ recommendation: 'advance', overall: 70, hasWarnings: false, notEnoughRoleplay: false });
  });
});
