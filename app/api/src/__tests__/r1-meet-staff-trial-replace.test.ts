/**
 * M044 S01: the staff-trial marker on a booking whose bot is SCHEDULED (lib/r1/meet/staff-trial.ts).
 * With `R1_MEET_VIDEO_SOURCE=staff` and video on, a change that alters what the bot records replaces
 * it with the public move's machinery (release undispatched only, `set_bot('replace')`, the ensure_bot
 * job), and the next bot is created with the new body under a fresh Idempotency-Key. With any other
 * setting only the marker is stored. Too close to the slot, dispatched, joining or finished: locked,
 * nothing changes. A failure part-way always leaves the booking a bot, and the read says the truth.
 * Recall is the offline fake behind the real client; the database is the in-memory 0142 fake.
 */
import { describe, expect, it } from 'vitest';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import type { R1StaffActor } from '../lib/r1/recording/access.js';
import {
  R1_MEET_STAFF_TRIAL_LOGS,
  r1MeetStaffTrialNeedsReplace,
  setR1MeetStaffTrial,
  type R1MeetStaffTrialDeps,
} from '../lib/r1/meet/staff-trial.js';
import { createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';

const ADMIN: R1StaffActor = { id: '7f000000-0000-4000-8000-0000000000c9', appRole: 'admin', active: true };
const keyOf = (eventId: string, version: number, keyAttempt: number) => `r1-meet-${eventId}-v${version}-k${keyAttempt}`;
const creates = (h: R1MeetHarness) => h.requests.filter((r) => r.op === 'create');
const layoutOf = (h: R1MeetHarness, n: number) =>
  (creates(h)[n]!.body as { recording_config: { video_mixed_layout?: string } }).recording_config.video_mixed_layout;
const MINUTE = 60_000;

function setup(env: Record<string, string> = { R1_MEET_VIDEO_SOURCE: 'staff' }) {
  const fullEnv = { R1_MEET_MEDIA_REQUIRED: 'off', ...env };
  const h = createR1MeetHarness({ env: fullEnv });
  let enqueueFails = false;
  const deps: R1MeetStaffTrialDeps = {
    db: h.db.client,
    now: () => h.now(),
    env: fullEnv,
    cutoffMinutes: 30,
    recall: () => h.client,
    enqueue: async (spec) => {
      if (enqueueFails) throw new Error('queue down');
      await h.deps.enqueue(spec);
    },
    log: h.deps.log,
  };
  return { h, deps, failEnqueue: () => { enqueueFails = true; } };
}

/** A booking with its scheduled bot, created as today (speaker for an unmarked booking). */
async function scheduled(h: R1MeetHarness, staffTrial = false) {
  const eventId = fixtureId();
  const created = await h.createBooking({ eventId });
  if (staffTrial) h.db.booking(created.bookingId)!.staff_trial = true;
  await expect(ensureBot(h.deps, created.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
  const row = () => h.db.booking(created.bookingId)!;
  const firstBot = row().recall_bot_id as string;
  h.requests.length = 0;
  h.logs.length = 0;
  return { id: created.bookingId, eventId, row, firstBot, startMs: Date.parse(row().start_at as string) };
}

const ensureJobs = (h: R1MeetHarness, id: string) =>
  h.db.jobs('ensure_bot').filter((job) => (job.payload as { booking_id?: string }).booking_id === id);
const errors = (h: R1MeetHarness) => h.logs.filter((l) => l.level === 'error').map((l) => l.meta);

describe('staff: a change that alters the bot replaces it', () => {
  it('marks, removes the scheduled bot, and the next bot records the candidate only under a fresh key', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', video_source: 'speaker', version: 0, key_attempt: 0 });

    const result = await setR1MeetStaffTrial(deps, ADMIN, b.id, true);
    expect(result).toMatchObject({ kind: 'ok', changed: true, botReplaced: true });
    if (result.kind === 'ok') expect(result.booking).toMatchObject({ status: 'pending', staff_trial: true });
    // The move's order: one GET, the DELETE of the undispatched bot, then the replace CAS.
    expect(h.requests.map((r) => r.op)).toEqual(['get', 'delete']);
    expect(h.recall.bots.has(b.firstBot)).toBe(false);
    expect(b.row()).toMatchObject({ status: 'pending', recall_bot_id: null, version: 1, key_attempt: 0, staff_trial: true });
    expect(ensureJobs(h, b.id)).toHaveLength(1);
    expect(h.logs).toContainEqual({ level: 'info', meta: { error_category: R1_MEET_STAFF_TRIAL_LOGS.botReplaced, error_type: 'marked' } });
    expect(errors(h)).toEqual([]);

    // The queued job: the next bot, from the persisted row, under v1-k0 (never the first create's key).
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([keyOf(b.eventId, 1, 0)]);
    expect(keyOf(b.eventId, 1, 0)).not.toBe(keyOf(b.eventId, 0, 0));
    expect(layoutOf(h, 0)).toBe('gallery_view_v2');
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', video_source: 'candidate', staff_trial: true });
    expect(b.row().recall_bot_id).not.toBe(b.firstBot);
    expect(h.recall.bots.size).toBe(1);
  });

  it('unmarking a candidate-only bot replaces it with a speaker one', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h, true);
    expect(b.row().video_source).toBe('candidate');
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, false)).resolves.toMatchObject({ kind: 'ok', changed: true, botReplaced: true });
    await ensureBot(h.deps, b.id, h.meta());
    expect(layoutOf(h, 0)).toBe('speaker_view');
    expect(b.row()).toMatchObject({ staff_trial: false, video_source: 'speaker', version: 1 });
  });

  it('the same value again: nothing at all (no Recall call, no write)', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h, true);
    h.db.calls.length = 0;
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toMatchObject({ kind: 'ok', changed: false, botReplaced: false });
    expect(h.requests).toEqual([]);
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', recall_bot_id: b.firstBot, version: 0 });
  });
});

describe('any other setting: the marker is stored, the bot is left alone', () => {
  it.each([
    [{ R1_MEET_VIDEO_SOURCE: 'speaker' }],
    [{ R1_MEET_VIDEO_SOURCE: 'candidate' }],
    [{}],
    [{ R1_MEET_VIDEO_SOURCE: 'staff', R1_MEET_VIDEO_ENABLED: 'off' }],
    [{ R1_MEET_VIDEO_SOURCE: 'nonsense' }],
  ])('%j', async (env) => {
    const { h, deps } = setup(env);
    const b = await scheduled(h);
    const before = { ...b.row() };
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toMatchObject({ kind: 'ok', changed: true, botReplaced: false });
    expect(h.requests).toEqual([]);
    expect(b.row()).toEqual({ ...before, staff_trial: true });
    expect(ensureJobs(h, b.id)).toHaveLength(0);
  });

  it('staff, but the bot already records what the marker asks for: stored only', () => {
    const env = { R1_MEET_VIDEO_SOURCE: 'staff' };
    expect(r1MeetStaffTrialNeedsReplace(env, { video_source: 'candidate' }, true)).toBe(false);
    expect(r1MeetStaffTrialNeedsReplace(env, { video_source: 'speaker' }, false)).toBe(false);
    expect(r1MeetStaffTrialNeedsReplace(env, { video_source: null }, false)).toBe(false);
    expect(r1MeetStaffTrialNeedsReplace(env, { video_source: null }, true)).toBe(true);
    expect(r1MeetStaffTrialNeedsReplace(env, { video_source: 'speaker' }, true)).toBe(true);
    expect(r1MeetStaffTrialNeedsReplace(env, { video_source: 'candidate' }, false)).toBe(true);
  });
});

describe('locked: nothing changes', () => {
  it('inside the move cutoff (30 minutes before the slot): starting_soon, no Recall call', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    h.setNow(b.startMs - 30 * MINUTE);
    const before = { ...b.row() };
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'locked', reason: 'starting_soon' });
    expect(h.requests).toEqual([]);
    expect(b.row()).toEqual(before);
  });

  it('one minute before the cutoff it still replaces', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    h.setNow(b.startMs - 31 * MINUTE);
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toMatchObject({ kind: 'ok', botReplaced: true });
  });

  it('Recall has already dispatched the bot (DELETE 405): bot_dispatched, the bot and the marker kept', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    h.recall.markDispatched(b.firstBot);
    const before = { ...b.row() };
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'locked', reason: 'bot_dispatched' });
    expect(b.row()).toEqual(before);
    expect(h.recall.bots.has(b.firstBot)).toBe(true);
    expect(h.requests.some((r) => r.op === 'leave')).toBe(false);
    expect(ensureJobs(h, b.id)).toHaveLength(0);
  });

  it.each(['bot_joining', 'human_present', 'in_call'])('%s: bot_dispatched, no Recall call', async (status) => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    b.row().status = status;
    const before = { ...b.row() };
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'locked', reason: 'bot_dispatched' });
    expect(h.requests).toEqual([]);
    expect(b.row()).toEqual(before);
  });

  it.each(['completed', 'cancelled', 'failed', 'drained'])('%s: finished', async (status) => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    b.row().status = status;
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'locked', reason: 'finished' });
    expect(h.requests).toEqual([]);
  });

  it('no generation left to replace into: no_generation, nothing removed', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    b.row().version = 50;
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'locked', reason: 'no_generation' });
    expect(h.requests).toEqual([]);
  });
});

describe('failures part-way never lose the interview, and the read tells the truth', () => {
  it('Recall unreadable before anything was removed: unavailable, bot and marker as they were', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    h.intercept('get', { status: 503 });
    const before = { ...b.row() };
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'unavailable' });
    expect(b.row()).toEqual(before);
    expect(errors(h)).toContainEqual({ error_category: R1_MEET_STAFF_TRIAL_LOGS.replaceFailed, error_type: 'release_failed' });
  });

  it('the DELETE reply is lost: one confirming GET, the replace, ensure_bot queued; the marker NOT written', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    h.intercept('delete', 'lost');
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'unavailable' });
    expect(h.requests.map((r) => r.op)).toEqual(['get', 'delete', 'get']);
    expect(b.row()).toMatchObject({ status: 'pending', recall_bot_id: null, version: 1, staff_trial: false });
    expect(ensureJobs(h, b.id)).toHaveLength(1);
    // The next bot follows the marker as it stands: today's video, and the read says so.
    await ensureBot(h.deps, b.id, h.meta());
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', staff_trial: false, video_source: 'speaker' });
  });

  it('the bot was replaced by another writer first: booking_changed; the next bot is still queued', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    h.afterRecall = (op) => {
      if (op === 'delete') b.row().key_attempt = 1;
    };
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'locked', reason: 'booking_changed' });
    expect(b.row().staff_trial).toBe(false);
    expect(ensureJobs(h, b.id)).toHaveLength(1);
    expect(errors(h)).toContainEqual({ error_category: R1_MEET_STAFF_TRIAL_LOGS.replaceFailed, error_type: 'replace_refused' });
  });

  it('the marker write fails after the replace: unavailable, ensure_bot still queued, the next bot follows the old marker', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    h.afterRecall = (op) => {
      if (op === 'delete') h.db.failNext('r1_meet_bookings');
    };
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toEqual({ kind: 'unavailable' });
    expect(b.row()).toMatchObject({ status: 'pending', version: 1, staff_trial: false });
    expect(ensureJobs(h, b.id)).toHaveLength(1);
    expect(errors(h)).toContainEqual({ error_category: R1_MEET_STAFF_TRIAL_LOGS.replaceFailed, error_type: 'marker_not_written' });
    await ensureBot(h.deps, b.id, h.meta());
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', staff_trial: false, video_source: 'speaker' });
  });

  it('the queue is down after the marker: the change stands (ok), one alert; maintenance re-drives the pending booking', async () => {
    const { h, deps, failEnqueue } = setup();
    const b = await scheduled(h);
    failEnqueue();
    await expect(setR1MeetStaffTrial(deps, ADMIN, b.id, true)).resolves.toMatchObject({ kind: 'ok', changed: true, botReplaced: true });
    expect(b.row()).toMatchObject({ status: 'pending', recall_bot_id: null, staff_trial: true });
    expect(errors(h)).toContainEqual({ error_category: R1_MEET_STAFF_TRIAL_LOGS.replaceFailed, error_type: 'enqueue_failed' });
  });

  it('logs closed words only: never an id', async () => {
    const { h, deps } = setup();
    const b = await scheduled(h);
    h.intercept('delete', 'lost');
    await setR1MeetStaffTrial(deps, ADMIN, b.id, true);
    const text = JSON.stringify(h.logs.filter((l) => String(l.meta.error_category).startsWith('r1_meet_staff_trial')));
    expect(text).not.toContain(b.id);
    expect(text).not.toContain(b.firstBot);
    expect(text).not.toContain(b.eventId);
  });
});
