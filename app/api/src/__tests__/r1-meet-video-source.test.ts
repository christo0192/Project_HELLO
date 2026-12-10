/**
 * M044 S01 (dark): whose picture the stored Meet video shows. `R1_MEET_VIDEO_SOURCE` (speaker | staff |
 * candidate) and `R1_MEET_SCREENSHARE_LAYOUT` (beside | overlap) are read when a bot is created
 * (video-config.ts); the builder (recall-bot.ts) turns `videoSource: 'candidate'` into Recall's
 * `gallery_view_v2` body; the create flow (bot-flow.ts) falls back to today's exact body under
 * `<key>-base`, then to the existing no-video `<key>-nv`, and stores what the attached bot records in
 * `r1_meet_bookings.video_source`. Recall is the offline fake behind the real client; no network.
 */
import { describe, expect, it } from 'vitest';
import { R1_MEET_DEFAULT_PROFILE_ID } from '../lib/r1/meet/profiles.js';
import { buildR1MeetCreateBotRequest, type R1MeetBotSettings } from '../lib/r1/meet/recall-bot.js';
import { ensureBot, r1MeetBaseIdempotencyKey } from '../lib/r1/meet/bot-flow.js';
import {
  r1MeetEffectiveVideoSource,
  r1MeetScreenshareLayoutSwitch,
  r1MeetVideoSourceSwitch,
} from '../lib/r1/meet/video-config.js';
import { REALTIME_URL, createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';

// ── The builder ─────────────────────────────────────────────────────────────

const BOOKING = {
  bookingId: '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e',
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  slotStart: '2026-12-01T10:30:00.000Z',
} as const;
const BUILDER_REALTIME = 'https://hello.example.test/api/integrations/recall/realtime';
const BASE_SETTINGS: R1MeetBotSettings = {
  realtimeWebhookUrl: BUILDER_REALTIME,
  botNameOverride: null,
  googleLoginGroupId: null,
  meetVideo: true,
};

/**
 * GOLDEN: today's video body (R1_MEET_VIDEO_ENABLED on, the shipped default), byte for byte, as the
 * builder wrote it before M044. Any byte of difference fails: a key, a value or the key order.
 */
const GOLDEN_VIDEO_BODY =
  '{"meeting_url":"https://meet.google.com/abc-defg-hij","bot_name":"Lexy","join_at":"2026-12-01T10:28:00.000Z",'
  + '"variant":{"google_meet":"web_4_core"},"automatic_leave":{"waiting_room_timeout":600,"noone_joined_timeout":900,'
  + '"everyone_left_timeout":{"timeout":90},"in_call_not_recording_timeout":900,"in_call_recording_timeout":2700,'
  + '"bot_detection":{"using_participant_events":{"timeout":600,"activate_after":1200},'
  + '"using_participant_names":{"matches":["notetaker","recorder","assistant"],"timeout":600,"activate_after":7200}}},'
  + '"recording_config":{"transcript":null,"video_mixed_mp4":{},"video_mixed_layout":"speaker_view",'
  + '"include_bot_in_recording":{"audio":true},"meeting_metadata":null,"participant_events":{},'
  + '"start_recording_on":"participant_join","retention":{"type":"timed","hours":48},'
  + '"realtime_endpoints":[{"type":"webhook","url":"https://hello.example.test/api/integrations/recall/realtime",'
  + '"events":["participant_events.join","participant_events.leave"]}]},'
  + '"chat":{"on_bot_join":{"send_to":"everyone","message":"Lexy is an AI interviewer from Interview Kickstart. This call is recorded.","pin":true},'
  + '"on_participant_join":{"message":"Lexy is an AI interviewer from Interview Kickstart. This call is recorded.","exclude_host":false}},'
  + '"metadata":{"booking_id":"0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e","profile":"r1_dex_sales"}}';

/** GOLDEN: today's no-video body (R1_MEET_VIDEO_ENABLED off), byte for byte. */
const GOLDEN_NO_VIDEO_BODY = GOLDEN_VIDEO_BODY.replace(
  '"recording_config":{"transcript":null,"video_mixed_mp4":{},"video_mixed_layout":"speaker_view",'
  + '"include_bot_in_recording":{"audio":true},"meeting_metadata":null,"participant_events":{},'
  + '"start_recording_on":"participant_join","retention":{"type":"timed","hours":48},',
  '"recording_config":{"transcript":null,"video_mixed_mp4":null,"meeting_metadata":null,"participant_events":{},'
  + '"start_recording_on":"participant_join","retention":{"type":"timed","hours":1},',
);

/** Today's video body with the candidate recording config: the only difference allowed. */
function candidateBody(layout: 'beside' | 'overlap'): string {
  const from = '"video_mixed_layout":"speaker_view",';
  expect(GOLDEN_VIDEO_BODY.split(from)).toHaveLength(2);
  return GOLDEN_VIDEO_BODY.replace(
    from,
    `"video_mixed_layout":"gallery_view_v2","video_mixed_participant_video_when_screenshare":"${layout}","video_separate_mp4":{},`,
  );
}

function bodyJson(settings: R1MeetBotSettings): string {
  const result = buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, BOOKING, settings);
  if (!result.ok) throw new Error(`builder refused: ${result.reason}`);
  return JSON.stringify(result.body);
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

describe('the builder: off is byte-identical (golden)', () => {
  it('video on, no new field: the golden video body', () => {
    expect(bodyJson(BASE_SETTINGS)).toBe(GOLDEN_VIDEO_BODY);
  });
  it('video on, videoSource speaker (and any layout): the golden video body', () => {
    expect(bodyJson({ ...BASE_SETTINGS, videoSource: 'speaker' })).toBe(GOLDEN_VIDEO_BODY);
    expect(bodyJson({ ...BASE_SETTINGS, videoSource: 'speaker', screenshareLayout: 'overlap' })).toBe(GOLDEN_VIDEO_BODY);
    expect(bodyJson({ ...BASE_SETTINGS, screenshareLayout: 'beside' })).toBe(GOLDEN_VIDEO_BODY);
  });
  it('video off: the golden no-video body, whatever the new fields say', () => {
    for (const extra of [{}, { videoSource: 'candidate' as const }, { videoSource: 'candidate' as const, screenshareLayout: 'overlap' as const }]) {
      expect(bodyJson({ ...BASE_SETTINGS, meetVideo: false, ...extra })).toBe(GOLDEN_NO_VIDEO_BODY);
      expect(bodyJson({ ...BASE_SETTINGS, meetVideo: undefined, ...extra })).toBe(GOLDEN_NO_VIDEO_BODY);
    }
  });
  it('a value that is not one of ours (a cast) fails safe: the golden body', () => {
    expect(bodyJson({ ...BASE_SETTINGS, videoSource: 'CANDIDATE' as never })).toBe(GOLDEN_VIDEO_BODY);
    expect(bodyJson({ ...BASE_SETTINGS, videoSource: 'candidate', screenshareLayout: 'hide' as never })).toBe(candidateBody('beside'));
  });
});

describe('the builder: the candidate body', () => {
  it('candidate + beside: gallery_view_v2, the camera beside a share, the separate MP4s; nothing else changes', () => {
    expect(bodyJson({ ...BASE_SETTINGS, videoSource: 'candidate', screenshareLayout: 'beside' })).toBe(candidateBody('beside'));
  });
  it('candidate with no layout: beside (the default)', () => {
    expect(bodyJson({ ...BASE_SETTINGS, videoSource: 'candidate' })).toBe(candidateBody('beside'));
  });
  it('candidate + overlap', () => {
    expect(bodyJson({ ...BASE_SETTINGS, videoSource: 'candidate', screenshareLayout: 'overlap' })).toBe(candidateBody('overlap'));
  });
  it('keeps what must stay: the 4-core bot, bot audio, 48 h, mixed MP4, the realtime webhook, start on join', () => {
    const result = buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, BOOKING, { ...BASE_SETTINGS, videoSource: 'candidate' });
    if (!result.ok) throw new Error(result.reason);
    expect(result.body.variant).toEqual({ google_meet: 'web_4_core' });
    expect(result.body.recording_config).toMatchObject({
      video_mixed_mp4: {},
      include_bot_in_recording: { audio: true },
      retention: { type: 'timed', hours: 48 },
      start_recording_on: 'participant_join',
      realtime_endpoints: [{ type: 'webhook', url: BUILDER_REALTIME }],
    });
    // Nothing of later slices: no websocket, separate audio, H.264 or pinning. Exactly these keys.
    expect(Object.keys(result.body.recording_config!)).toEqual([
      'transcript', 'video_mixed_mp4', 'video_mixed_layout', 'video_mixed_participant_video_when_screenshare',
      'video_separate_mp4', 'include_bot_in_recording', 'meeting_metadata', 'participant_events',
      'start_recording_on', 'retention', 'realtime_endpoints',
    ]);
    const text = JSON.stringify(result.body);
    for (const absent of ['websocket', 'audio_separate', 'video_separate_h264', 'video_separate_png', 'pin_']) {
      expect(text, absent).not.toContain(absent);
    }
  });
  it('with the media events, a page and a login group: only the recording config differs from today', () => {
    const extra: Partial<R1MeetBotSettings> = {
      mediaEvents: true,
      outputMediaUrl: 'https://hello.example.test/candidate/r1/meet#t=fixture',
      googleLoginGroupId: '7d3c2b1a-0f9e-4d8c-9b7a-6f5e4d3c2b1a',
    };
    const today = JSON.parse(bodyJson({ ...BASE_SETTINGS, ...extra })) as Record<string, unknown>;
    const candidate = JSON.parse(bodyJson({ ...BASE_SETTINGS, ...extra, videoSource: 'candidate' })) as Record<string, unknown>;
    expect(Object.keys(candidate)).toEqual(Object.keys(today));
    expect({ ...candidate, recording_config: null }).toEqual({ ...today, recording_config: null });
    const todayConfig = today.recording_config as Record<string, unknown>;
    const candidateConfig = candidate.recording_config as Record<string, unknown>;
    expect(candidateConfig).toEqual({
      ...todayConfig,
      video_mixed_layout: 'gallery_view_v2',
      video_mixed_participant_video_when_screenshare: 'beside',
      video_separate_mp4: {},
    });
  });
  it('the output is deep-frozen', () => {
    for (const settings of [BASE_SETTINGS, { ...BASE_SETTINGS, videoSource: 'candidate' as const, screenshareLayout: 'overlap' as const }]) {
      const result = buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, BOOKING, settings);
      if (!result.ok) throw new Error(result.reason);
      expect(isDeepFrozen(result.body)).toBe(true);
    }
  });
});

// ── The two settings ────────────────────────────────────────────────────────

describe('R1_MEET_VIDEO_SOURCE', () => {
  it.each([
    [undefined, 'speaker', false], ['', 'speaker', false], ['  ', 'speaker', false], ['speaker', 'speaker', false],
    [' SPEAKER ', 'speaker', false], ['staff', 'staff', false], ['Staff', 'staff', false], ['candidate', 'candidate', false],
    [' Candidate ', 'candidate', false],
    ['on', 'speaker', true], ['gallery', 'speaker', true], ['candidates', 'speaker', true], ['1', 'speaker', true],
  ])('%j -> %s, invalid %s', (value, setting, invalid) => {
    expect(r1MeetVideoSourceSwitch(value === undefined ? {} : { R1_MEET_VIDEO_SOURCE: value })).toEqual({ setting, invalid });
  });
  it('never throws on a strange environment', () => {
    expect(r1MeetVideoSourceSwitch({ R1_MEET_VIDEO_SOURCE: 7 as unknown as string })).toEqual({ setting: 'speaker', invalid: true });
    expect(r1MeetVideoSourceSwitch(undefined as unknown as NodeJS.ProcessEnv)).toEqual({ setting: 'speaker', invalid: false });
  });
  it('the effective source of one booking', () => {
    expect(r1MeetEffectiveVideoSource('speaker', false)).toBe('speaker');
    expect(r1MeetEffectiveVideoSource('speaker', true)).toBe('speaker');
    expect(r1MeetEffectiveVideoSource('staff', false)).toBe('speaker');
    expect(r1MeetEffectiveVideoSource('staff', true)).toBe('candidate');
    expect(r1MeetEffectiveVideoSource('candidate', false)).toBe('candidate');
    expect(r1MeetEffectiveVideoSource('candidate', true)).toBe('candidate');
  });
});

describe('R1_MEET_SCREENSHARE_LAYOUT', () => {
  it.each([
    [undefined, 'beside', false], ['', 'beside', false], ['beside', 'beside', false], [' BESIDE ', 'beside', false],
    ['overlap', 'overlap', false], ['Overlap', 'overlap', false],
    ['hide', 'beside', true], ['side', 'beside', true], ['true', 'beside', true],
  ])('%j -> %s, invalid %s', (value, layout, invalid) => {
    expect(r1MeetScreenshareLayoutSwitch(value === undefined ? {} : { R1_MEET_SCREENSHARE_LAYOUT: value })).toEqual({ layout, invalid });
  });
});

// ── The create flow ─────────────────────────────────────────────────────────

const keyOf = (eventId: string, version: number, keyAttempt: number) => `r1-meet-${eventId}-v${version}-k${keyAttempt}`;
const creates = (h: R1MeetHarness) => h.requests.filter((request) => request.op === 'create');
const errors = (h: R1MeetHarness) => h.logs.filter((line) => line.level === 'error').map((line) => line.meta);
const sentConfig = (h: R1MeetHarness, n: number) => (creates(h)[n]!.body as { recording_config: Record<string, unknown> }).recording_config;
const ENDPOINTS = [{ type: 'webhook', url: REALTIME_URL, events: ['participant_events.join', 'participant_events.leave'] }];

/** The flow's recording configs, keys in the builder's order. */
const VIDEO_CONFIG = {
  transcript: null,
  video_mixed_mp4: {},
  video_mixed_layout: 'speaker_view',
  include_bot_in_recording: { audio: true },
  meeting_metadata: null,
  participant_events: {},
  start_recording_on: 'participant_join',
  retention: { type: 'timed', hours: 48 },
  realtime_endpoints: ENDPOINTS,
};
const NO_VIDEO_CONFIG = {
  transcript: null,
  video_mixed_mp4: null,
  meeting_metadata: null,
  participant_events: {},
  start_recording_on: 'participant_join',
  retention: { type: 'timed', hours: 1 },
  realtime_endpoints: ENDPOINTS,
};
const candidateConfig = (layout: 'beside' | 'overlap') => ({
  transcript: null,
  video_mixed_mp4: {},
  video_mixed_layout: 'gallery_view_v2',
  video_mixed_participant_video_when_screenshare: layout,
  video_separate_mp4: {},
  include_bot_in_recording: { audio: true },
  meeting_metadata: null,
  participant_events: {},
  start_recording_on: 'participant_join',
  retention: { type: 'timed', hours: 48 },
  realtime_endpoints: ENDPOINTS,
});

async function pendingBooking(h: R1MeetHarness, staffTrial = false) {
  const eventId = fixtureId();
  const created = await h.createBooking({ eventId });
  if (staffTrial) h.db.booking(created.bookingId)!.staff_trial = true;
  h.timeline.length = 0;
  h.requests.length = 0;
  h.logs.length = 0;
  return { id: created.bookingId, eventId, key: keyOf(eventId, 0, 0), row: () => h.db.booking(created.bookingId)! };
}

function harness(env: Record<string, string> = {}) {
  return createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off', ...env } });
}

describe('the flow: which body, and what is stored', () => {
  it('unset (the default): today\'s video body, byte for byte, stored speaker, no alert', async () => {
    const h = harness();
    const b = await pendingBooking(h, true);
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(VIDEO_CONFIG));
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([b.key]);
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', video_source: 'speaker' });
    expect(errors(h)).toEqual([]);
  });
  it('speaker (said): the same', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'speaker', R1_MEET_SCREENSHARE_LAYOUT: 'overlap' });
    const b = await pendingBooking(h, true);
    await ensureBot(h.deps, b.id, h.meta());
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(VIDEO_CONFIG));
    expect(b.row().video_source).toBe('speaker');
    expect(errors(h)).toEqual([]);
  });
  it('staff, a booking NOT marked: today\'s body, stored speaker', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'staff' });
    const b = await pendingBooking(h, false);
    await ensureBot(h.deps, b.id, h.meta());
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(VIDEO_CONFIG));
    expect(b.row().video_source).toBe('speaker');
    expect(errors(h)).toEqual([]);
  });
  it('staff, a staff-trial booking: the candidate body (beside), stored candidate, under today\'s key', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'staff' });
    const b = await pendingBooking(h, true);
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(candidateConfig('beside')));
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([b.key]);
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', video_source: 'candidate', recall_bot_id: [...h.recall.bots.keys()][0] });
    expect(errors(h)).toEqual([]);
  });
  it('candidate: every booking, marked or not; the layout setting is used', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate', R1_MEET_SCREENSHARE_LAYOUT: 'overlap' });
    const b = await pendingBooking(h, false);
    await ensureBot(h.deps, b.id, h.meta());
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(candidateConfig('overlap')));
    expect(b.row().video_source).toBe('candidate');
    expect(errors(h)).toEqual([]);
  });
  it('a public-page booking marked as a staff trial: the candidate body under its own key space', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'staff' });
    const created = h.createPublicBooking();
    h.db.booking(created.bookingId)!.staff_trial = true;
    h.requests.length = 0;
    await expect(ensureBot(h.deps, created.bookingId, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(candidateConfig('beside')));
    expect(creates(h)[0]!.headers['idempotency-key']).toBe(`r1-meet-pb-${created.bookingId}-v0-k0`);
    expect(h.db.booking(created.bookingId)!.video_source).toBe('candidate');
  });
  it('video off: no video, the source never read (no alert even when malformed), stored speaker', async () => {
    const h = harness({ R1_MEET_VIDEO_ENABLED: 'off', R1_MEET_VIDEO_SOURCE: 'nonsense', R1_MEET_SCREENSHARE_LAYOUT: 'nonsense' });
    const b = await pendingBooking(h, true);
    await ensureBot(h.deps, b.id, h.meta());
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(NO_VIDEO_CONFIG));
    expect(b.row().video_source).toBe('speaker');
    expect(errors(h)).toEqual([]);
  });
});

describe('the flow: invalid settings', () => {
  it('a malformed source: today\'s body (speaker) and one closed alert; the value is never logged', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'gallery-please' });
    const b = await pendingBooking(h, true);
    await ensureBot(h.deps, b.id, h.meta());
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(VIDEO_CONFIG));
    expect(b.row().video_source).toBe('speaker');
    expect(errors(h)).toEqual([{ error_category: 'r1_meet_video_source_invalid' }]);
    expect(JSON.stringify(h.logs)).not.toContain('gallery-please');
  });
  it('a malformed layout with the candidate body: beside, and one closed alert', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate', R1_MEET_SCREENSHARE_LAYOUT: 'sideways' });
    const b = await pendingBooking(h);
    await ensureBot(h.deps, b.id, h.meta());
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(candidateConfig('beside')));
    expect(errors(h)).toEqual([{ error_category: 'r1_meet_screenshare_layout_invalid' }]);
    expect(JSON.stringify(h.logs)).not.toContain('sideways');
  });
  it('a malformed layout while the body is today\'s: not read, so no alert', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'staff', R1_MEET_SCREENSHARE_LAYOUT: 'sideways' });
    const b = await pendingBooking(h, false);
    await ensureBot(h.deps, b.id, h.meta());
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(VIDEO_CONFIG));
    expect(errors(h)).toEqual([]);
  });
});

describe('the flow: a refused candidate body never loses the interview', () => {
  it('refused (400), today\'s body accepted under <key>-base: one bot, stored speaker, one alert', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate' });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([b.key, `${b.key}-base`]);
    expect(JSON.stringify(sentConfig(h, 0))).toBe(JSON.stringify(candidateConfig('beside')));
    expect(JSON.stringify(sentConfig(h, 1))).toBe(JSON.stringify(VIDEO_CONFIG));
    // Apart from the recording config, the -base body is the candidate body (today's body exactly).
    expect({ ...(creates(h)[1]!.body as object), recording_config: null }).toEqual({ ...(creates(h)[0]!.body as object), recording_config: null });
    expect(h.recall.bots.size).toBe(1);
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', key_attempt: 0, video_source: 'speaker', recall_bot_id: [...h.recall.bots.keys()][0] });
    expect(errors(h)).toEqual([{ error_category: 'r1_meet_integrity_create_rejected', error_type: 'bad_request', http_status: 400 }]);
  });
  it('refused, <key>-base refused too: the existing no-video <key>-nv, three keys in order, stored speaker', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate' });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    h.recall.failNext(422, { body: { detail: 'Unprocessable.' } });
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([b.key, `${b.key}-base`, `${b.key}-nv`]);
    expect(JSON.stringify(sentConfig(h, 2))).toBe(JSON.stringify(NO_VIDEO_CONFIG));
    expect(h.recall.bots.size).toBe(1);
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', video_source: 'speaker' });
    expect(errors(h)).toEqual([
      { error_category: 'r1_meet_integrity_create_rejected', error_type: 'bad_request', http_status: 400 },
      { error_category: 'r1_meet_video_create_rejected', error_type: 'http_client_error', http_status: 422 },
    ]);
  });
  it('refused three times: today\'s failure handling (rotate, bot_create_failed), no bot', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate' });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    h.recall.failNext(400, { body: { meeting_url: ['Invalid.'] } });
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toEqual({ outcome: 'done', receipt: 'processed', code: 'bot_create_failed' });
    expect(creates(h)).toHaveLength(3);
    expect(h.recall.bots.size).toBe(0);
    expect(b.row()).toMatchObject({ status: 'failed', reason: 'bot_create_failed', key_attempt: 1, video_source: null });
    expect(errors(h).map((e) => e.error_category)).toEqual([
      'r1_meet_integrity_create_rejected',
      'r1_meet_video_create_rejected',
      'r1_meet_bot_create_failed',
    ]);
  });
  it('today\'s body refused under speaker: straight to <key>-nv, no -base step, no integrity alert', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'staff' });
    const b = await pendingBooking(h, false);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    await ensureBot(h.deps, b.id, h.meta());
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([b.key, `${b.key}-nv`]);
    expect(errors(h).map((e) => e.error_category)).toEqual(['r1_meet_video_create_rejected']);
  });
  it.each([429, 503])('a transient %s on the candidate body: deferred, retried WITH the candidate body, never downgraded', async (status) => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate' });
    const b = await pendingBooking(h);
    h.recall.failNext(status, status === 429 ? { headers: { 'Retry-After': '7' } } : {});
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ outcome: 'defer' });
    expect(creates(h)).toHaveLength(1);
    await expect(ensureBot(h.deps, b.id, h.meta({ deferCount: 1 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([b.key, b.key]);
    expect(JSON.stringify(sentConfig(h, 1))).toBe(JSON.stringify(candidateConfig('beside')));
    expect(b.row().video_source).toBe('candidate');
    expect(errors(h).some((e) => e.error_category === 'r1_meet_integrity_create_rejected')).toBe(false);
  });
  it('a transient answer on <key>-base: deferred; the next run meets the cached refusal and sends <key>-base again', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate' });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    h.intercept((req, op) => op === 'create' && String(req.headers['idempotency-key']).endsWith('-base'), { status: 503 });
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ outcome: 'defer' });
    expect(b.row()).toMatchObject({ status: 'pending', key_attempt: 0 });
    await expect(ensureBot(h.deps, b.id, h.meta({ deferCount: 1 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([b.key, `${b.key}-base`, b.key, `${b.key}-base`]);
    expect(h.recall.bots.size).toBe(1);
    expect(b.row().video_source).toBe('speaker');
  });
  it('a lost answer on <key>-base: the next run gets the SAME bot back, never a second one', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate' });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    h.intercept((req, op) => op === 'create' && String(req.headers['idempotency-key']).endsWith('-base'), 'lost');
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ outcome: 'defer' });
    expect(h.recall.bots.size).toBe(1);
    await expect(ensureBot(h.deps, b.id, h.meta({ deferCount: 1 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(h.recall.bots.size).toBe(1);
    expect(b.row()).toMatchObject({ recall_bot_id: [...h.recall.bots.keys()][0], video_source: 'speaker' });
  });
  it('<key>-base accepted but the attach never persisted: the re-run meets <key> (cached refusal), then <key>-base, and gets the SAME bot', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'candidate' });
    const b = await pendingBooking(h);
    h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    h.db.failNext('r1_meet_set_bot');
    await expect(ensureBot(h.deps, b.id, h.meta())).rejects.toThrow();
    expect(b.row()).toMatchObject({ status: 'pending', recall_bot_id: null, video_source: null });
    expect(h.recall.bots.size).toBe(1);
    const first = [...h.recall.bots.keys()][0];
    await expect(ensureBot(h.deps, b.id, h.meta({ attempts: 2 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(h).map((c) => c.headers['idempotency-key'])).toEqual([b.key, `${b.key}-base`, b.key, `${b.key}-base`]);
    expect(h.recall.bots.size).toBe(1);
    expect(b.row()).toMatchObject({ status: 'bot_scheduled', recall_bot_id: first, video_source: 'speaker' });
  });
  it('the three keys are three spaces', () => {
    expect(r1MeetBaseIdempotencyKey('r1-meet-x-v0-k0')).toBe('r1-meet-x-v0-k0-base');
  });
});

describe('the flow: a booking that changes between runs', () => {
  it('a mark made after the bot exists changes nothing: the bot keeps what it records', async () => {
    const h = harness({ R1_MEET_VIDEO_SOURCE: 'staff' });
    const b = await pendingBooking(h, false);
    await ensureBot(h.deps, b.id, h.meta());
    b.row().staff_trial = true;
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ outcome: 'done', code: 'not_pending' });
    expect(creates(h)).toHaveLength(1);
    expect(b.row().video_source).toBe('speaker');
  });
});
