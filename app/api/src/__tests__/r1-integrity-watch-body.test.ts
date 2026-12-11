/**
 * M044 S03 (dark): the create-bot body streams the call to the integrity watcher (contracts 4.3,
 * design 1.4) only when the booking's effective integrity mode is not off AND `R1_WATCH_URL` is a valid
 * base; with anything absent the body is today's, byte for byte. A body Recall refuses for its body goes
 * back as today's exact body under `<key>-base` (one alert), then (video on) the existing `<key>-nv`;
 * what the made bot streams is recorded (0175 `r1_integrity_bots`) before the attach, and a streaming
 * bot gets its pre-wake job four minutes before it joins. Recall is the offline fake behind the real
 * client; the integrity store is the in-memory fake.
 */
import { describe, expect, it } from 'vitest';
import { R1_MEET_DEFAULT_PROFILE_ID } from '../lib/r1/meet/profiles.js';
import { R1_MEET_WATCH_REALTIME_EVENTS, buildR1MeetCreateBotRequest, type R1MeetBotSettings } from '../lib/r1/meet/recall-bot.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import type { R1MeetFlowDeps } from '../lib/r1/meet/recall-actions.js';
import { R1_INTEGRITY_PREWAKE_LEAD_MS } from '../lib/r1/meet/integrity/prewake.js';
import { REALTIME_URL, createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';
import { createFakeIntegrity, type FakeIntegrity } from './support/r1-integrity-fake-store.js';

// ── The builder ─────────────────────────────────────────────────────────────

const BOOKING = {
  bookingId: '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e',
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  slotStart: '2026-12-01T10:30:00.000Z',
} as const;
const BUILDER_REALTIME = 'https://hello.example.test/api/integrations/recall/realtime';
const WSS = 'wss://watch.example.test';
const SOCKET = `${WSS}/v1/recall/${BOOKING.bookingId}/`;
const BASE: R1MeetBotSettings = { realtimeWebhookUrl: BUILDER_REALTIME, botNameOverride: null, googleLoginGroupId: null, meetVideo: true };

/** GOLDEN: today's video body, byte for byte (the same pin as r1-meet-video-source.test.ts). */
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

/** One replacement that must find its text exactly once. */
function swap(body: string, from: string, to: string): string {
  expect(body.split(from), from).toHaveLength(2);
  return body.replace(from, to);
}

const GOLDEN_NO_VIDEO_BODY = swap(
  GOLDEN_VIDEO_BODY,
  '"recording_config":{"transcript":null,"video_mixed_mp4":{},"video_mixed_layout":"speaker_view",'
  + '"include_bot_in_recording":{"audio":true},"meeting_metadata":null,"participant_events":{},'
  + '"start_recording_on":"participant_join","retention":{"type":"timed","hours":48},',
  '"recording_config":{"transcript":null,"video_mixed_mp4":null,"meeting_metadata":null,"participant_events":{},'
  + '"start_recording_on":"participant_join","retention":{"type":"timed","hours":1},',
);

function candidateBody(layout: 'beside' | 'overlap'): string {
  return swap(GOLDEN_VIDEO_BODY, '"video_mixed_layout":"speaker_view",',
    `"video_mixed_layout":"gallery_view_v2","video_mixed_participant_video_when_screenshare":"${layout}","video_separate_mp4":{},`);
}

/** The watcher's websocket endpoint, after our webhook (contracts 4.3 events in order). */
function socket(video: boolean): string {
  const events = [
    ...(video ? ['video_separate_h264.data'] : []),
    'audio_separate_raw.data', 'participant_events.join', 'participant_events.leave',
    'participant_events.screenshare_on', 'participant_events.screenshare_off',
  ];
  return `{"type":"websocket","url":"${SOCKET}","events":${JSON.stringify(events)}}`;
}

/** Today's body with the integrity fields: the only bytes that may differ. */
function withWatch(body: string, kind: 'none' | 'speaker' | 'candidate'): string {
  let out = body;
  if (kind === 'none') out = swap(out, '"video_mixed_mp4":null,', '"video_mixed_mp4":null,"audio_separate_raw":{},');
  if (kind === 'speaker') out = swap(out, '"video_mixed_layout":"speaker_view",', '"video_mixed_layout":"speaker_view","audio_separate_raw":{},');
  if (kind === 'candidate') out = swap(out, '"video_separate_mp4":{},', '"video_separate_mp4":{},"video_separate_h264":{},"audio_separate_raw":{},');
  return swap(out, '"events":["participant_events.join","participant_events.leave"]}]',
    `"events":["participant_events.join","participant_events.leave"]},${socket(kind === 'candidate')}]`);
}

function bodyJson(settings: R1MeetBotSettings): string {
  const result = buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, BOOKING, settings);
  if (!result.ok) throw new Error(`builder refused: ${result.reason}`);
  return JSON.stringify(result.body);
}

describe('the builder: every combination (golden)', () => {
  it('no integrity (absent or null): today\'s bodies, byte for byte', () => {
    for (const integrity of [undefined, null]) {
      const extra = integrity === undefined ? {} : { integrity };
      expect(bodyJson({ ...BASE, ...extra })).toBe(GOLDEN_VIDEO_BODY);
      expect(bodyJson({ ...BASE, ...extra, meetVideo: false })).toBe(GOLDEN_NO_VIDEO_BODY);
      expect(bodyJson({ ...BASE, ...extra, videoSource: 'candidate' })).toBe(candidateBody('beside'));
      expect(bodyJson({ ...BASE, ...extra, videoSource: 'candidate', screenshareLayout: 'overlap' })).toBe(candidateBody('overlap'));
    }
  });
  it('integrity, video off: separate raw audio and the websocket, no H.264 (whatever the source says)', () => {
    expect(bodyJson({ ...BASE, meetVideo: false, integrity: { wssBase: WSS } })).toBe(withWatch(GOLDEN_NO_VIDEO_BODY, 'none'));
    expect(bodyJson({ ...BASE, meetVideo: false, videoSource: 'candidate', integrity: { wssBase: WSS } }))
      .toBe(withWatch(GOLDEN_NO_VIDEO_BODY, 'none'));
  });
  it('integrity, speaker video: separate raw audio and the websocket, no H.264', () => {
    expect(bodyJson({ ...BASE, integrity: { wssBase: WSS } })).toBe(withWatch(GOLDEN_VIDEO_BODY, 'speaker'));
    expect(bodyJson({ ...BASE, videoSource: 'speaker', integrity: { wssBase: WSS } })).toBe(withWatch(GOLDEN_VIDEO_BODY, 'speaker'));
  });
  it('integrity, candidate video: the H.264 too, and the H.264 event first', () => {
    expect(bodyJson({ ...BASE, videoSource: 'candidate', integrity: { wssBase: WSS } })).toBe(withWatch(candidateBody('beside'), 'candidate'));
    expect(bodyJson({ ...BASE, videoSource: 'candidate', screenshareLayout: 'overlap', integrity: { wssBase: WSS } }))
      .toBe(withWatch(candidateBody('overlap'), 'candidate'));
  });
  it('with the media events: the webhook keeps them, the websocket has its own six (or five)', () => {
    const result = buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, BOOKING, {
      ...BASE, mediaEvents: true, videoSource: 'candidate', integrity: { wssBase: WSS },
    });
    if (!result.ok) throw new Error(result.reason);
    const endpoints = result.body.recording_config!.realtime_endpoints!;
    expect(endpoints).toHaveLength(2);
    expect(endpoints[0]).toMatchObject({ type: 'webhook', url: BUILDER_REALTIME });
    expect(endpoints[0]!.events).toHaveLength(6);
    expect(endpoints[1]).toEqual({ type: 'websocket', url: SOCKET, events: [...R1_MEET_WATCH_REALTIME_EVENTS] });
    expect(Object.isFrozen(endpoints[1])).toBe(true);
  });
  it('a port in the base is kept; the socket keeps the trailing slash', () => {
    const json = bodyJson({ ...BASE, integrity: { wssBase: 'wss://watch.example.test:8443' } });
    expect(json).toContain('"url":"wss://watch.example.test:8443/v1/recall/0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e/"');
  });
  it.each([
    'https://watch.example.test', 'ws://watch.example.test', 'wss://watch.example.test/', 'wss://watch.example.test/x',
    'wss://u:p@watch.example.test', 'wss://watch.example.test?x=1', 'wss://watch.example.test#a', '', 'wss://', 7,
  ])('refuses an integrity base that is not wss://<host> (%j): invalid_watch_url', (wssBase) => {
    expect(buildR1MeetCreateBotRequest(R1_MEET_DEFAULT_PROFILE_ID, BOOKING, { ...BASE, integrity: { wssBase: wssBase as string } }))
      .toEqual({ ok: false, reason: 'invalid_watch_url' });
  });
});

// ── The create flow ─────────────────────────────────────────────────────────

const keyOf = (eventId: string) => `r1-meet-${eventId}-v0-k0`;
const creates = (h: R1MeetHarness) => h.requests.filter((request) => request.op === 'create');
const errors = (h: R1MeetHarness) => h.logs.filter((line) => line.level === 'error').map((line) => line.meta);
const sentConfig = (h: R1MeetHarness, n: number) => (creates(h)[n]!.body as { recording_config: Record<string, unknown> }).recording_config;
const WATCH_URL = 'https://watch.example.test';
const ON = { R1_MEET_INTEGRITY: 'on', R1_WATCH_URL: WATCH_URL };

interface World {
  readonly h: R1MeetHarness;
  readonly fake: FakeIntegrity;
  readonly deps: R1MeetFlowDeps;
  readonly id: string;
  readonly key: string;
  readonly row: () => Record<string, unknown>;
}

async function world(env: Record<string, string>, options: { staffTrial?: boolean; wired?: boolean } = {}): Promise<World> {
  const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off', ...env } });
  const fake = createFakeIntegrity();
  const eventId = fixtureId();
  const created = await h.createBooking({ eventId });
  if (options.staffTrial === true) h.db.booking(created.bookingId)!.staff_trial = true;
  h.requests.length = 0;
  h.logs.length = 0;
  const deps: R1MeetFlowDeps = options.wired === false ? h.deps : { ...h.deps, integrity: { store: fake.store, push: async () => 'ok' } };
  return { h, fake, deps, id: created.bookingId, key: keyOf(eventId), row: () => h.db.booking(created.bookingId)! };
}

const socketOf = (config: Record<string, unknown>) => (config.realtime_endpoints as Array<Record<string, unknown>>)[1];

describe('the flow: which body, what is recorded, the pre-wake', () => {
  it('integrity off (unset): today\'s body, nothing recorded, no pre-wake, R1_WATCH_URL never read (no alert even when malformed)', async () => {
    const w = await world({ R1_WATCH_URL: 'not a url' });
    await expect(ensureBot(w.deps, w.id, w.h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(JSON.stringify(sentConfig(w.h, 0))).not.toContain('websocket');
    expect(JSON.stringify(sentConfig(w.h, 0))).not.toContain('audio_separate_raw');
    expect(w.fake.bots.size).toBe(0);
    expect(w.h.db.jobs('integrity_prewake')).toHaveLength(0);
    expect(errors(w.h)).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });
  it('staff, a booking NOT marked: off for it, today\'s body', async () => {
    const w = await world({ R1_MEET_INTEGRITY: 'staff', R1_WATCH_URL: WATCH_URL });
    await ensureBot(w.deps, w.id, w.h.meta());
    expect(socketOf(sentConfig(w.h, 0))).toBeUndefined();
    expect(w.fake.bots.size).toBe(0);
  });
  it('staff, a staff-trial booking: the stream, recorded as streaming, the pre-wake four minutes before the join', async () => {
    const w = await world({ R1_MEET_INTEGRITY: 'staff', R1_WATCH_URL: WATCH_URL }, { staffTrial: true });
    await expect(ensureBot(w.deps, w.id, w.h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    const config = sentConfig(w.h, 0);
    expect(config.audio_separate_raw).toEqual({});
    expect(config.video_separate_h264).toBeUndefined();
    expect(socketOf(config)).toMatchObject({ type: 'websocket', url: `wss://watch.example.test/v1/recall/${w.id}/` });
    const botId = String(w.row().recall_bot_id);
    expect([...w.fake.bots.values()]).toEqual([expect.objectContaining({ recallBotId: botId, bookingId: w.id, watchStream: true, watchVideo: false, prewake: 'none' })]);
    // Recorded BEFORE the attach.
    expect(w.fake.calls.indexOf('recordBot')).toBeGreaterThanOrEqual(0);
    const jobs = w.h.db.jobs('integrity_prewake');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toEqual({ kind: 'integrity_prewake', booking_id: w.id, recall_bot_id: botId, trigger: 'join' });
    const joinMs = Date.parse(String(w.row().start_at)) - 120_000;
    expect(Date.parse(String(jobs[0]!.scheduled_at))).toBe(joinMs - R1_INTEGRITY_PREWAKE_LEAD_MS);
    expect(errors(w.h)).toEqual([]);
  });
  it('on, with the candidate video: the H.264 too, recorded with live video', async () => {
    const w = await world({ ...ON, R1_MEET_VIDEO_ENABLED: 'on', R1_MEET_VIDEO_SOURCE: 'candidate' });
    await ensureBot(w.deps, w.id, w.h.meta());
    const config = sentConfig(w.h, 0);
    expect(config.video_separate_h264).toEqual({});
    expect(config.video_mixed_layout).toBe('gallery_view_v2');
    expect((socketOf(config)!.events as string[])[0]).toBe('video_separate_h264.data');
    expect([...w.fake.bots.values()][0]).toMatchObject({ watchStream: true, watchVideo: true });
    expect(w.row().video_source).toBe('candidate');
  });
  it('observe: the stream too (the watcher records; Lexy only logs)', async () => {
    const w = await world({ R1_MEET_INTEGRITY: 'observe', R1_WATCH_URL: WATCH_URL });
    await ensureBot(w.deps, w.id, w.h.meta());
    expect(socketOf(sentConfig(w.h, 0))).toBeDefined();
  });
  it.each([
    ['unset', {}],
    ['blank', { R1_WATCH_URL: '  ' }],
  ])('on, R1_WATCH_URL %s: today\'s body, nothing recorded, one closed alert', async (word, extra) => {
    const w = await world({ R1_MEET_INTEGRITY: 'on', ...extra });
    await ensureBot(w.deps, w.id, w.h.meta());
    expect(socketOf(sentConfig(w.h, 0))).toBeUndefined();
    expect(w.fake.bots.size).toBe(0);
    expect(errors(w.h)).toEqual([{ error_category: 'r1_watch_url_invalid', error_type: 'unset' }]);
    expect(word).toBeTruthy();
  });
  it.each([
    'http://watch.example.test', 'https://watch.example.test/v1', 'https://user:secret@watch.example.test',
    'https://watch.example.test/?a=1', 'https://watch.example.test/#x', 'watch.example.test',
  ])('on, R1_WATCH_URL %s: invalid, today\'s body, one closed alert; the value never logged', async (url) => {
    const w = await world({ R1_MEET_INTEGRITY: 'on', R1_WATCH_URL: url });
    await ensureBot(w.deps, w.id, w.h.meta());
    expect(socketOf(sentConfig(w.h, 0))).toBeUndefined();
    expect(errors(w.h)).toEqual([{ error_category: 'r1_watch_url_invalid', error_type: 'invalid' }]);
    expect(JSON.stringify(w.h.logs)).not.toContain('watch.example');
  });
  it('a malformed switch: off (fail safe), one closed alert, today\'s body', async () => {
    const w = await world({ R1_MEET_INTEGRITY: 'yes please', R1_WATCH_URL: WATCH_URL });
    await ensureBot(w.deps, w.id, w.h.meta());
    expect(socketOf(sentConfig(w.h, 0))).toBeUndefined();
    expect(errors(w.h)).toEqual([{ error_category: 'r1_meet_integrity_switch_invalid' }]);
  });
  it('the integrity ports not wired: no stream asked for (nothing could be recorded), one closed alert', async () => {
    const w = await world(ON, { wired: false });
    await expect(ensureBot(w.deps, w.id, w.h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(socketOf(sentConfig(w.h, 0))).toBeUndefined();
    expect(errors(w.h)).toEqual([{ error_category: 'r1_meet_integrity_unwired' }]);
  });
  it('a slot that starts within four minutes of the join: the pre-wake runs now', async () => {
    const h = createR1MeetHarness({ env: { R1_MEET_MEDIA_REQUIRED: 'off', ...ON } });
    const fake = createFakeIntegrity();
    const created = await h.createBooking({ eventId: fixtureId(), startAt: new Date(h.now() + 3 * 60_000).toISOString() });
    await ensureBot({ ...h.deps, integrity: { store: fake.store, push: async () => 'ok' } }, created.bookingId, h.meta());
    const jobs = h.db.jobs('integrity_prewake');
    expect(jobs).toHaveLength(1);
    expect(Date.parse(String(jobs[0]!.scheduled_at))).toBe(h.now());
  });
  it('a failure to queue the pre-wake never fails the create: one closed alert', async () => {
    const w = await world(ON);
    const deps: R1MeetFlowDeps = {
      ...w.deps,
      enqueue: async (spec, opts) => {
        if (spec.payload.kind === 'integrity_prewake') throw new Error('queue down');
        return w.h.deps.enqueue(spec, opts);
      },
    };
    await expect(ensureBot(deps, w.id, w.h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(errors(w.h)).toEqual([{ error_category: 'r1_integrity_prewake_enqueue_failed', error_type: 'join' }]);
  });
});

describe('the flow: a body refused for the integrity fields never loses the interview', () => {
  it('video on (speaker): refused, today\'s exact body under <key>-base, one alert, recorded NOT streaming, no pre-wake', async () => {
    const w = await world({ ...ON, R1_MEET_VIDEO_ENABLED: 'on' });
    w.h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    await expect(ensureBot(w.deps, w.id, w.h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(w.h).map((c) => c.headers['idempotency-key'])).toEqual([w.key, `${w.key}-base`]);
    expect(socketOf(sentConfig(w.h, 0))).toBeDefined();
    // The -base body is today's video body exactly.
    const base = sentConfig(w.h, 1);
    expect(base.realtime_endpoints).toEqual([{ type: 'webhook', url: REALTIME_URL, events: ['participant_events.join', 'participant_events.leave'] }]);
    expect(base.audio_separate_raw).toBeUndefined();
    expect(base.video_mixed_layout).toBe('speaker_view');
    expect({ ...(creates(w.h)[1]!.body as object), recording_config: null }).toEqual({ ...(creates(w.h)[0]!.body as object), recording_config: null });
    expect(w.h.recall.bots.size).toBe(1);
    expect([...w.fake.bots.values()]).toEqual([expect.objectContaining({ recallBotId: w.row().recall_bot_id, watchStream: false, watchVideo: false })]);
    expect(w.h.db.jobs('integrity_prewake')).toHaveLength(0);
    expect(errors(w.h)).toEqual([{ error_category: 'r1_meet_integrity_create_rejected', error_type: 'bad_request', http_status: 400 }]);
  });
  it('video OFF: the body carrying only the integrity fields takes the same -base path (today\'s no-video body)', async () => {
    const w = await world({ ...ON, R1_MEET_VIDEO_ENABLED: 'off' });
    w.h.recall.failNext(422, { body: { detail: 'Unprocessable.' } });
    await expect(ensureBot(w.deps, w.id, w.h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(w.h).map((c) => c.headers['idempotency-key'])).toEqual([w.key, `${w.key}-base`]);
    const base = sentConfig(w.h, 1);
    expect(base.video_mixed_mp4).toBeNull();
    expect(base.audio_separate_raw).toBeUndefined();
    expect((base.realtime_endpoints as unknown[]).length).toBe(1);
    expect(w.row().video_source).toBe('speaker');
    expect([...w.fake.bots.values()][0]).toMatchObject({ watchStream: false });
    expect(errors(w.h).map((e) => e.error_category)).toEqual(['r1_meet_integrity_create_rejected']);
  });
  it('video OFF, -base refused too: today\'s failure handling (no -nv: there is nothing plainer), no bot', async () => {
    const w = await world({ ...ON, R1_MEET_VIDEO_ENABLED: 'off' });
    w.h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    w.h.recall.failNext(400, { body: { meeting_url: ['Invalid.'] } });
    await expect(ensureBot(w.deps, w.id, w.h.meta())).resolves.toMatchObject({ code: 'bot_create_failed' });
    expect(creates(w.h).map((c) => c.headers['idempotency-key'])).toEqual([w.key, `${w.key}-base`]);
    expect(w.h.recall.bots.size).toBe(0);
    expect(w.fake.bots.size).toBe(0);
    expect(errors(w.h).map((e) => e.error_category)).toEqual(['r1_meet_integrity_create_rejected', 'r1_meet_bot_create_failed']);
  });
  it('candidate video + integrity: refused, -base refused, then the existing -nv; three keys in order, one bot', async () => {
    const w = await world({ ...ON, R1_MEET_VIDEO_ENABLED: 'on', R1_MEET_VIDEO_SOURCE: 'candidate' });
    w.h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    w.h.recall.failNext(400, { body: { recording_config: ['Invalid.'] } });
    await expect(ensureBot(w.deps, w.id, w.h.meta())).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(w.h).map((c) => c.headers['idempotency-key'])).toEqual([w.key, `${w.key}-base`, `${w.key}-nv`]);
    expect(sentConfig(w.h, 2).video_mixed_mp4).toBeNull();
    expect(w.h.recall.bots.size).toBe(1);
    expect([...w.fake.bots.values()][0]).toMatchObject({ watchStream: false, watchVideo: false });
    expect(errors(w.h).map((e) => e.error_category)).toEqual(['r1_meet_integrity_create_rejected', 'r1_meet_video_create_rejected']);
  });
  it.each([429, 503])('a transient %s on the integrity body: deferred, retried WITH the stream, never downgraded', async (status) => {
    const w = await world(ON);
    w.h.recall.failNext(status, status === 429 ? { headers: { 'Retry-After': '7' } } : {});
    await expect(ensureBot(w.deps, w.id, w.h.meta())).resolves.toMatchObject({ outcome: 'defer' });
    expect(w.fake.bots.size).toBe(0);
    await expect(ensureBot(w.deps, w.id, w.h.meta({ deferCount: 1 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(creates(w.h).map((c) => c.headers['idempotency-key'])).toEqual([w.key, w.key]);
    expect(socketOf(sentConfig(w.h, 1))).toBeDefined();
    expect([...w.fake.bots.values()][0]).toMatchObject({ watchStream: true });
  });
  it('a crash between the record and the attach replays to the SAME bot and the same row', async () => {
    const w = await world(ON);
    w.h.db.failNext('r1_meet_set_bot');
    await expect(ensureBot(w.deps, w.id, w.h.meta())).rejects.toThrow();
    expect(w.fake.bots.size).toBe(1);
    const first = [...w.h.recall.bots.keys()][0];
    await expect(ensureBot(w.deps, w.id, w.h.meta({ attempts: 2 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(w.h.recall.bots.size).toBe(1);
    expect(w.fake.bots.size).toBe(1);
    expect(w.row().recall_bot_id).toBe(first);
    expect(w.h.db.jobs('integrity_prewake')).toHaveLength(1);
  });
  it('A5: the switch turned OFF between a create and its replay: the cached bot streams, so its row is written from Recall\'s answer and it gets its pre-wake', async () => {
    const w = await world(ON);
    // The create reached Recall (a streaming bot), then the record failed before the attach.
    w.fake.failWith = new Error('r1_integrity_db_error');
    await expect(ensureBot(w.deps, w.id, w.h.meta())).rejects.toThrow('r1_integrity_db_error');
    expect(w.fake.bots.size).toBe(0);
    w.fake.failWith = null;
    const off: R1MeetFlowDeps = { ...w.deps, env: { R1_MEET_MEDIA_REQUIRED: 'off' } };
    await expect(ensureBot(off, w.id, w.h.meta({ attempts: 2 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    // This run sent today's body under the same key; Recall answered the first (streaming) bot.
    expect(socketOf(sentConfig(w.h, 1))).toBeUndefined();
    expect(w.h.recall.bots.size).toBe(1);
    expect([...w.fake.bots.values()]).toEqual([expect.objectContaining({ recallBotId: w.row().recall_bot_id, bookingId: w.id, watchStream: true, watchVideo: false })]);
    expect(w.h.db.jobs('integrity_prewake')).toHaveLength(1);
  });
  it('A5: the switch turned ON between a create and its replay: the cached bot does not stream, recorded as not streaming, no pre-wake', async () => {
    const w = await world({ R1_WATCH_URL: WATCH_URL });
    w.h.db.failNext('r1_meet_set_bot');
    await expect(ensureBot(w.deps, w.id, w.h.meta())).rejects.toThrow();
    expect(w.fake.bots.size).toBe(0);
    await expect(ensureBot({ ...w.deps, env: { R1_MEET_MEDIA_REQUIRED: 'off', ...ON } }, w.id, w.h.meta({ attempts: 2 })))
      .resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(socketOf(sentConfig(w.h, 1))).toBeDefined();
    expect(w.h.recall.bots.size).toBe(1);
    expect([...w.fake.bots.values()]).toEqual([expect.objectContaining({ watchStream: false, watchVideo: false })]);
    expect(w.h.db.jobs('integrity_prewake')).toHaveLength(0);
  });
  it('a failed record (the database) fails the run before the attach; the re-run records and attaches', async () => {
    const w = await world(ON);
    w.fake.failWith = new Error('r1_integrity_db_error');
    await expect(ensureBot(w.deps, w.id, w.h.meta())).rejects.toThrow('r1_integrity_db_error');
    expect(w.row().status).toBe('pending');
    w.fake.failWith = null;
    await expect(ensureBot(w.deps, w.id, w.h.meta({ attempts: 2 }))).resolves.toMatchObject({ code: 'bot_scheduled' });
    expect(w.h.recall.bots.size).toBe(1);
  });
});
