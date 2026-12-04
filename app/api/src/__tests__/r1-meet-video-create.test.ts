/**
 * Meet interview video at bot creation (owner, 2026-12-02: "ship it as switched on only"):
 * `R1_MEET_VIDEO_ENABLED` is a kill switch read when the bot is created (video-config.ts), and the
 * interview is never lost to the video (bot-flow.ts): a create Recall refuses for its body is sent again
 * at once without video under `<key>-nv`; anything transient keeps today's handling and is retried WITH
 * video. Recall is the offline fake (support/recall-fake.ts) behind the real client.
 */
import { describe, expect, it } from 'vitest';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import { r1MeetVideoSwitch } from '../lib/r1/meet/video-config.js';
import { MEET_URL, REALTIME_URL, createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';

const keyOf = (eventId: string, version: number, keyAttempt: number) => `r1-meet-${eventId}-v${version}-k${keyAttempt}`;
const creates = (h: R1MeetHarness) => h.requests.filter((request) => request.op === 'create');

async function pendingBooking(h: R1MeetHarness) {
  const eventId = fixtureId();
  const created = await h.createBooking({ eventId });
  h.timeline.length = 0;
  h.requests.length = 0;
  h.logs.length = 0;
  return { id: created.bookingId, eventId, row: () => h.db.booking(created.bookingId)! };
}

const CHAT = 'Lexy is an AI interviewer from Interview Kickstart. This call is recorded.';
const ENDPOINTS = [{ type: 'webhook', url: REALTIME_URL, events: ['participant_events.join', 'participant_events.leave'] }];

/** The create body, keys in the order the builder writes them; `video` picks the recording config. */
function body(bookingId: string, startAt: string, video: boolean): Record<string, unknown> {
  return {
    meeting_url: MEET_URL,
    bot_name: 'Lexy',
    join_at: new Date(Date.parse(startAt) - 120_000).toISOString(),
    variant: { google_meet: 'web_4_core' },
    automatic_leave: {
      waiting_room_timeout: 600,
      noone_joined_timeout: 900,
      everyone_left_timeout: { timeout: 90 },
      in_call_not_recording_timeout: 900,
      in_call_recording_timeout: 2700,
      bot_detection: {
        using_participant_events: { timeout: 600, activate_after: 1200 },
        using_participant_names: { matches: ['notetaker', 'recorder', 'assistant'], timeout: 600, activate_after: 7200 },
      },
    },
    recording_config: video
      ? {
          transcript: null,
          video_mixed_mp4: {},
          video_mixed_layout: 'speaker_view',
          include_bot_in_recording: { audio: true },
          meeting_metadata: null,
          participant_events: {},
          start_recording_on: 'participant_join',
          retention: { type: 'timed', hours: 48 },
          realtime_endpoints: ENDPOINTS,
        }
      : {
          transcript: null,
          video_mixed_mp4: null,
          meeting_metadata: null,
          participant_events: {},
          start_recording_on: 'participant_join',
          retention: { type: 'timed', hours: 1 },
          realtime_endpoints: ENDPOINTS,
        },
    chat: {
      on_bot_join: { send_to: 'everyone', message: CHAT, pin: true },
      on_participant_join: { message: CHAT, exclude_host: false },
    },
    metadata: { booking_id: bookingId, profile: 'r1_dex_sales' },
  };
}

/** The exact serialized body (key order included) of the n-th create. */
const sent = (h: R1MeetHarness, n: number): string => JSON.stringify(creates(h)[n]!.body);
const errors = (h: R1MeetHarness) => h.logs.filter((line) => line.level === 'error').map((line) => line.meta);

describe('the kill switch', () => {
  it.each([
    [undefined, true, false], ['', true, false], ['  ', true, false], ['1', true, false], ['TRUE', true, false],
    [' on ', true, false], ['yes', true, false],
    ['0', false, false], ['false', false, false], [' Off ', false, false], ['NO', false, false],
    ['enabled', false, true], ['2', false, true], ['offf', false, true],
  ])('%j -> enabled %s, invalid %s', (value, enabled, invalid) => {
    expect(r1MeetVideoSwitch(value === undefined ? {} : { R1_MEET_VIDEO_ENABLED: value })).toEqual({ enabled, invalid });
  });
});

describe('the create body', () => {
  it('unset (the shipped default): the video body, byte for byte, under today\'s key', async () => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(sent(h, 0)).toBe(JSON.stringify(body(b.id, b.row().start_at as string, true)));
    expect(creates(h)[0]!.headers['idempotency-key']).toBe(keyOf(b.eventId, 0, 0));
    expect(errors(h)).toEqual([]);
  });
  it.each(['0', 'false', 'off', 'no'])('%s: today\'s body, byte for byte', async (value) => {
    const h = createR1MeetHarness({ env: { R1_MEET_VIDEO_ENABLED: value, R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    await ensureBot(h.deps, b.id, h.meta());
    expect(sent(h, 0)).toBe(JSON.stringify(body(b.id, b.row().start_at as string, false)));
    expect(errors(h)).toEqual([]);
  });
  it('a malformed value: OFF (the proven path) with one closed alert, no value logged', async () => {
    const h = createR1MeetHarness({ env: { R1_MEET_VIDEO_ENABLED: 'maybe-later', R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    await ensureBot(h.deps, b.id, h.meta());
    expect(sent(h, 0)).toBe(JSON.stringify(body(b.id, b.row().start_at as string, false)));
    expect(errors(h)).toEqual([{ error_category: 'r1_meet_video_switch_invalid' }]);
    expect(JSON.stringify(h.logs)).not.toContain('maybe-later');
  });
});

describe('the interview is never lost to the video', () => {
  it('refused with video (400), accepted without: one bot, under <key>-nv, one closed alert', async () => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h)).toHaveLength(2);
    expect(sent(h, 0)).toBe(JSON.stringify(body(b.id, b.row().start_at as string, true)));
    expect(sent(h, 1)).toBe(JSON.stringify(body(b.id, b.row().start_at as string, false)));
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([keyOf(b.eventId, 0, 0), `${keyOf(b.eventId, 0, 0)}-nv`]);
    expect(h.recall.bots.size).toBe(1);
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', key_attempt: 0, recall_bot_id: [...h.recall.bots.keys()][0] });
    expect(errors(h)).toEqual([{ error_category: 'r1_meet_video_create_rejected', error_type: 'bad_request', http_status: 400 }]);
  });
  it('a 422 is a body refusal too', async () => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    h.recall.failNext(422, { body: { detail: 'Unprocessable.' } });
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h)).toHaveLength(2);
    expect(errors(h)[0]).toMatchObject({ error_category: 'r1_meet_video_create_rejected', http_status: 422 });
  });
  it('refused both ways: today\'s failure handling (rotate, bot_create_failed), no bot', async () => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    h.recall.failNext(400, { body: { meeting_url: ['Invalid.'] } });
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toEqual({ outcome: 'done', receipt: 'processed', code: 'bot_create_failed' });
    expect(creates(h)).toHaveLength(2);
    expect(h.recall.bots.size).toBe(0);
    expect(b.row()).toMatchObject({ status: 'failed', reason: 'bot_create_failed', key_attempt: 1 });
    expect(errors(h)).toEqual([
      { error_category: 'r1_meet_video_create_rejected', error_type: 'bad_request', http_status: 400 },
      { error_category: 'r1_meet_bot_create_failed', error_type: 'bad_request', http_status: 400 },
    ]);
  });
  it.each([429, 500, 503, 507])('a transient %s is NOT a body refusal: deferred, retried WITH video, never downgraded', async (status) => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    h.recall.failNext(status, status === 429 ? { headers: { 'Retry-After': '7' } } : {});
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ outcome: 'defer' });
    expect(creates(h)).toHaveLength(1);
    expect(errors(h).some((line) => line.error_category === 'r1_meet_video_create_rejected')).toBe(false);
    await expect(ensureBot(h.deps, b.id, h.meta({ deferCount: 1 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    for (const n of [0, 1]) expect(sent(h, n)).toBe(JSON.stringify(body(b.id, b.row().start_at as string, true)));
    expect(creates(h).every((c) => !String(c.headers['idempotency-key']).endsWith('-nv'))).toBe(true);
    expect(h.recall.bots.size).toBe(1);
  });
  it.each([401, 402, 403])('a %s is about the key, credit or WAF, not the body: no downgrade', async (status) => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    h.recall.failNext(status, { body: { detail: 'No.' } });
    await ensureBot(h.deps, b.id, h.meta());
    expect(creates(h)).toHaveLength(1);
    expect(errors(h).some((line) => line.error_category === 'r1_meet_video_create_rejected')).toBe(false);
  });
  it('a lost answer on the no-video retry: the next run meets the cached refusal and the SAME -nv bot', async () => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off' } });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    h.intercept((req, op) => op === 'create' && String(req.headers['idempotency-key']).endsWith('-nv'), 'lost');
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ outcome: 'defer' });
    expect(h.recall.bots.size).toBe(1);
    await expect(ensureBot(h.deps, b.id, h.meta({ deferCount: 1 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    // Recall answered the video key with its cached 400, the -nv key with its first bot: one bot.
    expect(h.recall.bots.size).toBe(1);
    expect(b.row().recall_bot_id).toBe([...h.recall.bots.keys()][0]);
  });
});
