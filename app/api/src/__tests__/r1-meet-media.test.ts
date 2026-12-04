/**
 * Microphone and camera required in a Meet R1 interview (2026-12-04, dark behind
 * `R1_MEET_MEDIA_REQUIRED`): the API side (media-config.ts, recall-bot.ts, recall-event.ts, jobs.ts,
 * media.ts, media-ports.ts, routes/recall-webhook.ts).
 *
 * Pinned:
 *  - the switch: closed values, anything else is off plus an alert, the value never logged;
 *  - the Recall create body is byte for byte today's while the switch is off (the builder and
 *    `ensureBot`), and asks for the four media events after join and leave otherwise;
 *  - the receiver admits the four events only with the switch on, on the real-time endpoint only;
 *    a malformed body is still `malformed_event`; the participant's name is never read;
 *  - the job parser takes them with a participant and refuses them without;
 *  - the handler: only the CURRENT bot of a live booking, never the bot's own participant, never a
 *    second human (a host and a guest: the guest is the candidate), a join not arrived yet waits;
 *    one closed log line per event; the state pushed as two attributes on the bridge participant,
 *    newest Recall time per kind, so a stale or out-of-order event never wins; a push that fails
 *    throws a closed code (the queue retries) and touches nothing; a missing bridge is harmless;
 *  - `media_sync`: waits for the bound session, pushes once the bridge is there, ends when superseded;
 *  - no name, id, ticket or time in any log line.
 *
 * Fake data only.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { armBridge } from '../lib/r1/meet/arm.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import { getR1MeetConfig } from '../lib/r1/meet/config.js';
import { r1MeetMediaSyncDefinition, r1MeetRecallEventDefinition } from '../lib/r1/meet/event-handler.js';
import { parseRecallEventJob, r1MeetJobMeta, r1MeetJobs, type R1MeetJobMeta } from '../lib/r1/meet/jobs.js';
import { R1_MEET_MEDIA_SWITCH_INVALID, r1MeetMediaActive, r1MeetMediaSwitch } from '../lib/r1/meet/media-config.js';
import { createR1MeetMediaPorts, type R1MeetMediaRoomClient } from '../lib/r1/meet/media-ports.js';
import {
  R1_MEET_MEDIA_ATTRIBUTES,
  R1_MEET_MEDIA_END_LINES,
  r1MeetMediaAttributes,
  r1MeetMediaCandidate,
  r1MeetNewestMediaState,
  type R1MeetMediaEventRow,
} from '../lib/r1/meet/media.js';
import { R1_MEET_DEFAULT_PROFILE_ID } from '../lib/r1/meet/profiles.js';
import { buildR1MeetCreateBotRequest, type R1MeetBotSettings } from '../lib/r1/meet/recall-bot.js';
import { buildR1MeetRecallEventJob } from '../lib/r1/meet/recall-event.js';
import { createRecallWebhookRouter } from '../routes/recall-webhook.js';
import { FIXTURE_DEX_USER_ID } from './support/ashby-schedule-fixture.js';
import { makeRecallWebhookSecret, signRecallWebhook } from './support/meet-webhook-signing.js';
import { BRIDGE_PAGE_URL, BRIDGE_SOURCE, createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';
import { createR1MeetReceiptsFake } from './support/r1-meet-receipts-fake.js';

const SEC = 1000;
const MIN = 60 * SEC;
const iso = (ms: number): string => new Date(ms).toISOString();
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MEDIA_EVENTS = [
  'participant_events.microphone_on',
  'participant_events.microphone_off',
  'participant_events.webcam_on',
  'participant_events.webcam_off',
];
const ON = { R1_MEET_VIDEO_ENABLED: 'off', R1_MEET_MEDIA_REQUIRED: 'on' };
const OBSERVE = { R1_MEET_VIDEO_ENABLED: 'off', R1_MEET_MEDIA_REQUIRED: 'observe' };
const OFF = { R1_MEET_VIDEO_ENABLED: 'off', R1_MEET_MEDIA_REQUIRED: 'off' };
const UNSET = { R1_MEET_VIDEO_ENABLED: 'off' };

// ── The switch ──────────────────────────────────────────────────────────────

describe('R1_MEET_MEDIA_REQUIRED', () => {
  it('reads the three closed values; anything else is off and invalid', () => {
    const read = (value: string | undefined) => r1MeetMediaSwitch(value === undefined ? {} : { R1_MEET_MEDIA_REQUIRED: value });
    // ON by default (owner 2026-12-05); `off` is the kill switch.
    expect(read(undefined)).toEqual({ mode: 'on', invalid: false });
    for (const value of ['', '  ', 'on', 'On', ' on ']) expect(read(value)).toEqual({ mode: 'on', invalid: false });
    for (const value of ['off', 'OFF', ' Off ']) expect(read(value)).toEqual({ mode: 'off', invalid: false });
    for (const value of ['observe', ' OBSERVE ']) expect(read(value)).toEqual({ mode: 'observe', invalid: false });
    for (const value of ['1', 'true', 'yes', 'enabled', 'onn', 'observ']) expect(read(value)).toEqual({ mode: 'off', invalid: true });
    expect(r1MeetMediaActive({ R1_MEET_MEDIA_REQUIRED: 'observe' })).toBe(true);
    expect(r1MeetMediaActive({})).toBe(true);
    expect(r1MeetMediaActive({ R1_MEET_MEDIA_REQUIRED: 'off' })).toBe(false);
    expect(r1MeetMediaActive({ R1_MEET_MEDIA_REQUIRED: 'yes' })).toBe(false);
    expect(Object.isFrozen(read('on'))).toBe(true);
  });
});

// ── The Recall create body ──────────────────────────────────────────────────

const REALTIME_URL = 'https://hello.example.test/api/integrations/recall/realtime';
const SLOT = '2030-01-02T10:00:00.000Z';
function build(extra: Partial<R1MeetBotSettings> = {}) {
  const result = buildR1MeetCreateBotRequest(
    R1_MEET_DEFAULT_PROFILE_ID,
    { bookingId: fixtureId(), meetingUrl: 'https://meet.google.com/abc-defg-hij', slotStart: SLOT },
    { realtimeWebhookUrl: REALTIME_URL, botNameOverride: null, googleLoginGroupId: null, ...extra },
  );
  if (!result.ok) throw new Error(result.reason);
  return result.body;
}

describe('the Recall create body', () => {
  it('is byte for byte today while the switch is off', () => {
    const id = fixtureId();
    const make = (extra: Partial<R1MeetBotSettings>) => {
      const result = buildR1MeetCreateBotRequest(
        R1_MEET_DEFAULT_PROFILE_ID,
        { bookingId: id, meetingUrl: 'https://meet.google.com/abc-defg-hij', slotStart: SLOT },
        { realtimeWebhookUrl: REALTIME_URL, botNameOverride: null, googleLoginGroupId: null, ...extra },
      );
      return JSON.stringify(result);
    };
    expect(make({ mediaEvents: false })).toBe(make({}));
    expect(make({ meetVideo: true, mediaEvents: false })).toBe(make({ meetVideo: true }));
    expect(build().recording_config?.realtime_endpoints?.[0]?.events).toEqual([
      'participant_events.join',
      'participant_events.leave',
    ]);
  });

  it('asks for the four media events after join and leave when on, and changes nothing else', () => {
    for (const meetVideo of [false, true]) {
      const off = build({ meetVideo });
      const on = build({ meetVideo, mediaEvents: true });
      expect(on.recording_config?.realtime_endpoints?.[0]?.events).toEqual([
        'participant_events.join',
        'participant_events.leave',
        ...MEDIA_EVENTS,
      ]);
      const strip = (body: typeof on) => JSON.parse(JSON.stringify(body, (key, value) => (key === 'events' ? null : value)));
      expect({ ...strip(on), metadata: null }).toEqual({ ...strip(off), metadata: null });
    }
  });

  it('ensureBot sends the old body with the switch off or invalid, the events with observe or on', async () => {
    for (const [env, events, alert] of [
      [OFF, 2, false],
      [UNSET, 6, false],
      [{ ...OFF, R1_MEET_MEDIA_REQUIRED: 'bogus-value' }, 2, true],
      [OBSERVE, 6, false],
      [ON, 6, false],
    ] as const) {
      const h = createR1MeetHarness({ env: { ...env } });
      const created = await h.createBooking({ startAt: iso(h.now() + MIN) });
      expect(await ensureBot(h.deps, created.bookingId, h.meta())).toMatchObject({ code: 'bot_scheduled' });
      const create = h.requests.find((r) => r.op === 'create')!;
      const sent = (create.body as { recording_config: { realtime_endpoints: Array<{ events: string[] }> } }).recording_config;
      expect(sent.realtime_endpoints[0]!.events).toHaveLength(events);
      expect(h.alerts().includes(R1_MEET_MEDIA_SWITCH_INVALID)).toBe(alert);
      expect(JSON.stringify(h.logs)).not.toContain('bogus-value');
    }
  });
});

// ── The receiver's parser and the job parser ────────────────────────────────

const BOT_ID = '7f000000-0000-4000-8000-000000000001';
const BOOKING_ID = '7f000000-0000-4000-8000-0000000000b1';

function mediaBody(event: string, participant: Record<string, unknown> | null = { id: 100, is_host: false }, botId: unknown = BOT_ID) {
  return {
    event,
    data: {
      data: {
        participant,
        timestamp: { absolute: '2026-12-01T10:32:05.250Z', relative: 12.5 },
        data: null,
      },
      bot: { id: botId, metadata: { booking_id: BOOKING_ID, profile: 'r1_dex_sales' } },
    },
  };
}

describe('the receiver parser', () => {
  it('admits the four media events on the real-time endpoint only, and only with mediaEvents', () => {
    for (const event of MEDIA_EVENTS) {
      expect(buildR1MeetRecallEventJob(mediaBody(event), 'realtime')).toEqual({ ok: false, reason: 'ignored_event' });
      expect(buildR1MeetRecallEventJob(mediaBody(event), 'realtime', { mediaEvents: false })).toEqual({ ok: false, reason: 'ignored_event' });
      expect(buildR1MeetRecallEventJob(mediaBody(event), 'status', { mediaEvents: true })).toEqual({ ok: false, reason: 'ignored_event' });
      const job = buildR1MeetRecallEventJob(mediaBody(event), 'realtime', { mediaEvents: true });
      expect(job).toEqual({
        ok: true,
        eventType: event,
        bookingId: BOOKING_ID,
        payload: {
          kind: 'recall_event',
          event_type: event,
          recall_bot_id: BOT_ID,
          booking_id: BOOKING_ID,
          occurred_at: '2026-12-01T10:32:05.250Z',
          sub_code: null,
          participant: { id: 100, is_host: false, is_bot: null },
        },
      });
      // The job parser takes exactly this payload back.
      if (job.ok) expect(parseRecallEventJob(job.payload)).toMatchObject({ eventType: event, participant: { id: 100 } });
    }
  });

  it('keeps malformed bodies malformed, and never reads the participant name', () => {
    expect(buildR1MeetRecallEventJob(mediaBody(MEDIA_EVENTS[0]!, undefined, 'not-a-uuid'), 'realtime', { mediaEvents: true }))
      .toEqual({ ok: false, reason: 'malformed_event' });
    expect(buildR1MeetRecallEventJob({ event: 7 }, 'realtime', { mediaEvents: true })).toEqual({ ok: false, reason: 'malformed_event' });
    const participant = { id: 100, is_host: false };
    Object.defineProperty(participant, 'name', { enumerable: true, get: () => { throw new Error('name read'); } });
    const job = buildR1MeetRecallEventJob(mediaBody('participant_events.webcam_off', participant), 'realtime', { mediaEvents: true });
    expect(job.ok).toBe(true);
    expect(JSON.stringify(job)).not.toContain('name');
  });

  it('the job parser refuses a media event without a participant or with a bad one', () => {
    const base = { kind: 'recall_event', recall_bot_id: BOT_ID, booking_id: null, occurred_at: null, sub_code: null };
    expect(parseRecallEventJob({ ...base, event_type: 'participant_events.webcam_on', participant: null })).toBeNull();
    expect(parseRecallEventJob({ ...base, event_type: 'participant_events.webcam_on', participant: { id: 'x', is_host: null, is_bot: null } })).toBeNull();
    expect(parseRecallEventJob({ ...base, event_type: 'participant_events.webcam_toggled', participant: { id: 1, is_host: null, is_bot: null } })).toBeNull();
    expect(parseRecallEventJob({ ...base, event_type: 'participant_events.webcam_on', participant: { id: 1, is_host: null, is_bot: null } }))
      .toMatchObject({ eventType: 'participant_events.webcam_on' });
  });
});

// ── The route ───────────────────────────────────────────────────────────────

describe('the real-time route', () => {
  const secret = makeRecallWebhookSecret();
  const meet = getR1MeetConfig({
    R1_MEET_ENABLED: 'true',
    RECALL_API_KEY: ['fixture', 'recall', 'key'].join('-'),
    RECALL_WEBHOOK_SECRET: secret,
    R1_MEET_ASHBY_DEX_USER_ID: FIXTURE_DEX_USER_ID,
    WEB_ORIGIN: 'https://hello.example.test',
  });
  const NOW_MS = Date.parse('2026-12-01T10:33:00.000Z');

  async function post(env: NodeJS.ProcessEnv, event: string) {
    const receipts = createR1MeetReceiptsFake();
    const app = express();
    app.use('/api/integrations/recall', createRecallWebhookRouter({
      r1Config: () => ({ enabled: true }),
      meetConfig: () => meet,
      receipts,
      now: () => NOW_MS,
      env,
    }));
    const body = JSON.stringify(mediaBody(event));
    const headers = signRecallWebhook({ secret, id: `msg_media${Math.random().toString(36).slice(2, 12)}`, timestamp: NOW_MS / 1000, body });
    const call = request(app).post('/api/integrations/recall/realtime').set('Content-Type', 'application/json');
    for (const [name, value] of Object.entries(headers)) call.set(name, value);
    return { res: await call.send(body), receipts };
  }

  it('ignores a media event with the switch off, records it with observe or on', async () => {
    const off = await post({ R1_MEET_MEDIA_REQUIRED: 'off' }, 'participant_events.webcam_off');
    expect(off.res.status).toBe(200);
    expect(off.res.body).toEqual({ ok: true, status: 'ignored' });
    for (const env of [{}, { R1_MEET_MEDIA_REQUIRED: 'observe' }, { R1_MEET_MEDIA_REQUIRED: 'on' }]) {
      const on = await post(env, 'participant_events.webcam_off');
      expect(on.res.status).toBe(200);
      expect(on.res.body).toEqual({ ok: true, status: 'accepted' });
    }
  });
});

// ── The pure rules ──────────────────────────────────────────────────────────

describe('the candidate and the newest state', () => {
  const join = (id: number | null, isHost: boolean | null = null) => ({ type: 'join' as const, participantId: id, isHost });
  const leave = (id: number | null) => ({ type: 'leave' as const, participantId: id });

  it('is the one person present, else the one guest among them, else nobody', () => {
    expect(r1MeetMediaCandidate([], null)).toBeNull();
    expect(r1MeetMediaCandidate([join(5)], null)).toBe(5);
    // The bot's own participant is never the candidate.
    expect(r1MeetMediaCandidate([join(5), join(9)], 9)).toBe(5);
    // Two guests: nobody (never a second human).
    expect(r1MeetMediaCandidate([join(5), join(6)], null)).toBeNull();
    // HR (host) and the candidate (guest): the guest.
    expect(r1MeetMediaCandidate([join(5), join(6, true)], null)).toBe(5);
    // The candidate left and rejoined with a new id (Meet): the new one.
    expect(r1MeetMediaCandidate([join(7), leave(5), join(5)], null)).toBe(7);
    expect(r1MeetMediaCandidate([leave(5), join(5)], null)).toBeNull();
  });

  it('keeps the newest Recall time per kind; a stale or out-of-order row never wins', () => {
    const row = (kind: 'mic' | 'cam', on: boolean, at: string, participantId = 5): R1MeetMediaEventRow =>
      ({ kind, on, participantId, occurredAt: at });
    // Newest delivery first: the camera went on at :10 and its stale "off" of :05 arrived later.
    const rows = [
      row('cam', false, '2030-01-01T10:00:05.000Z'),
      row('cam', true, '2030-01-01T10:00:10.000Z'),
      row('mic', false, '2030-01-01T10:00:20.000Z'),
      row('mic', true, '2030-01-01T10:00:30.000Z', 6),
      { kind: 'mic', on: true, participantId: 5, occurredAt: null } as R1MeetMediaEventRow,
    ];
    const state = r1MeetNewestMediaState(rows, 5);
    expect(state).toEqual({ cam: { on: true, atMs: Date.parse('2030-01-01T10:00:10.000Z') }, mic: { on: false, atMs: Date.parse('2030-01-01T10:00:20.000Z') } });
    expect(r1MeetMediaAttributes(state)).toEqual({
      r1_meet_mic: `off:${Date.parse('2030-01-01T10:00:20.000Z')}`,
      r1_meet_cam: `on:${Date.parse('2030-01-01T10:00:10.000Z')}`,
    });
    expect(r1MeetMediaAttributes({})).toEqual({});
    expect(R1_MEET_MEDIA_ATTRIBUTES).toEqual({ mic: 'r1_meet_mic', cam: 'r1_meet_cam' });
  });
});

// ── The handler, through the real store fake and the real ports ─────────────

interface World {
  readonly h: R1MeetHarness;
  readonly id: string;
  readonly botId: string;
  readonly sessionId: string;
  readonly pushes: Array<{ room: string; identity: string; attributes: Record<string, string> }>;
  /** What the next push does: 'ok', a LiveKit not_found, or another failure. */
  mode: 'ok' | 'not_found' | 'fail';
}

function countingRandom(): (bytes: number) => Buffer {
  let n = 0;
  return (bytes) => Buffer.alloc(bytes, ++n);
}

async function world(env: NodeJS.ProcessEnv = ON, options: { bind?: boolean } = {}): Promise<World> {
  const h = createR1MeetHarness({ env: { ...env }, random: countingRandom() });
  const pushes: World['pushes'] = [];
  const state = { mode: 'ok' as World['mode'] };
  const rooms = (): R1MeetMediaRoomClient => ({
    async updateParticipant(room, identity, update) {
      if (state.mode === 'not_found') throw Object.assign(new Error('requested participant not found'), { status: 404, code: 'not_found' });
      if (state.mode === 'fail') throw Object.assign(new Error('server unavailable'), { status: 503, code: 'unavailable' });
      pushes.push({ room, identity, attributes: { ...update.attributes } });
      return {};
    },
  });
  (h.deps as { media?: unknown }).media = createR1MeetMediaPorts(h.db.client, {
    rooms,
    endpoint: () => ({ url: 'wss://lk.example.test', apiKey: 'k', apiSecret: 's', target: 'r1' }),
  });
  const created = await h.createBooking({ startAt: iso(h.now() + MIN) });
  expect(await ensureBot(h.deps, created.bookingId, h.meta())).toMatchObject({ code: 'bot_scheduled' });
  const row = h.db.booking(created.bookingId)!;
  const id = row.id as string;
  const botId = row.recall_bot_id as string;
  h.recall.markDispatched(botId);
  h.recall.setStatus(botId, 'in_call_recording');
  expect((await h.db.store.transition({ bookingId: id, from: 'bot_scheduled', to: 'human_present', reason: 'eligible', nowIso: iso(h.now()) })).status).toBe('ok');
  const booking = (await h.db.store.getBooking(id))!;
  expect(await armBridge(h.deps, booking, h.meta())).toMatchObject({ code: 'armed' });
  const output = h.requests.filter((r) => r.op === 'output_media').at(-1)!;
  const url = (output.body as { camera: { config: { url: string } } }).camera.config.url;
  const ticket = url.slice(`${BRIDGE_PAGE_URL}#t=`.length).split('&')[0]!;
  let sessionId = '';
  if (options.bind !== false) {
    expect((await h.db.claimTicket(ticket, iso(h.now()), BRIDGE_SOURCE)).data).toMatchObject({ status: 'ok' });
    const session = h.db.addSession({ interview_round_id: row.round_id, status: 'in_progress' });
    expect((await h.db.bind(id, session.id as string, iso(h.now()), )).data).toMatchObject({ status: 'ok' });
    sessionId = session.id as string;
  }
  h.logs.length = 0;
  return Object.assign(state, { h, id, botId, sessionId, pushes }) as World;
}

/** What the receiver writes for one Recall webhook: the durable job row. Answers the payload. */
function deliverRow(w: World, type: string, d: { participantId?: number | null; isHost?: boolean | null; isBot?: boolean | null; at?: number } = {}) {
  const receiptId = fixtureId();
  const payload = {
    kind: 'recall_event',
    event_type: type,
    recall_bot_id: w.botId,
    booking_id: w.id,
    occurred_at: iso(d.at ?? w.h.now()),
    sub_code: null,
    participant: { id: d.participantId === undefined ? 101 : d.participantId, is_host: d.isHost ?? null, is_bot: d.isBot ?? null },
    receipt_id: receiptId,
    source: 'recall',
  };
  w.h.db.enqueue({ payload, dedupKey: `r1-meet:receipt:${receiptId}`, maxAttempts: 5 });
  return payload;
}

async function run(w: World, payload: Record<string, unknown>, meta: R1MeetJobMeta = w.h.meta()) {
  const job = r1MeetRecallEventDefinition.parse(payload);
  expect(job).not.toBeNull();
  return r1MeetRecallEventDefinition.run(w.h.deps, job!, meta);
}

const mediaLines = (w: World) => w.h.logs.filter((line) => line.meta.error_category === 'r1_meet_media_event').map((line) => line.meta.error_type);

function expectClosedLogs(w: World): void {
  for (const line of w.h.logs) {
    const text = JSON.stringify(line);
    expect(text).not.toMatch(UUID_ANYWHERE);
    expect(text).not.toMatch(/\d{10,}/);
    expect(text).not.toContain('meet-');
    expect(text).not.toContain('#t=');
  }
}

describe('a media event of the candidate', () => {
  it('logs one closed line and pushes the newest state onto the bridge participant', async () => {
    const w = await world();
    await run(w, deliverRow(w, 'participant_events.join'));
    w.h.advance(SEC);
    const t1 = w.h.now();
    expect(await run(w, deliverRow(w, 'participant_events.webcam_on'))).toMatchObject({ code: 'media_pushed' });
    w.h.advance(SEC);
    const t2 = w.h.now();
    expect(await run(w, deliverRow(w, 'participant_events.microphone_off'))).toMatchObject({ code: 'media_pushed' });
    expect(mediaLines(w)).toEqual(['cam_on', 'mic_off']);
    expect(w.pushes.map((p) => p.identity)).toEqual([`meet-${w.sessionId.slice(0, 8)}`, `meet-${w.sessionId.slice(0, 8)}`]);
    expect(w.pushes[0]!.room).toBe(`screening-${w.sessionId}`);
    expect(w.pushes.at(-1)!.attributes).toEqual({ r1_meet_cam: `on:${t1}`, r1_meet_mic: `off:${t2}` });
    // Nothing about the booking moved.
    expect(w.h.db.booking(w.id)!.status).toBe('in_call');
    expectClosedLogs(w);
  });

  it('S1: a candidate who rejoins (a new participant id) gets unknown with the new join time, never the old state', async () => {
    const w = await world();
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 101 }));
    await run(w, deliverRow(w, 'participant_events.webcam_on', { participantId: 101 }));
    await run(w, deliverRow(w, 'participant_events.microphone_on', { participantId: 101 }));
    w.h.advance(60 * SEC);
    await run(w, deliverRow(w, 'participant_events.leave', { participantId: 101 }));
    w.h.advance(5 * SEC);
    const rejoinAt = w.h.now();
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 102 }));
    // The rejoined candidate toggles nothing: the arm's sync (or any later event) writes unknown.
    const spec = r1MeetJobs.mediaSync(w.id, 0, w.h.db.booking(w.id)!.ticket_arms as number);
    expect(await r1MeetMediaSyncDefinition.run(w.h.deps, r1MeetMediaSyncDefinition.parse(spec.payload)!, w.h.meta()))
      .toMatchObject({ code: 'media_synced' });
    expect(w.pushes.at(-1)!.attributes).toEqual({ r1_meet_mic: `unknown:${rejoinAt}`, r1_meet_cam: `unknown:${rejoinAt}` });
    // Its own event later replaces the unknown of that kind only.
    w.h.advance(SEC);
    await run(w, deliverRow(w, 'participant_events.webcam_off', { participantId: 102 }));
    expect(w.pushes.at(-1)!.attributes).toEqual({ r1_meet_mic: `unknown:${rejoinAt}`, r1_meet_cam: `off:${w.h.now()}` });
  });

  it('a stale event delivered late never overwrites a newer one', async () => {
    const w = await world();
    await run(w, deliverRow(w, 'participant_events.join'));
    const early = w.h.now() + SEC;
    const late = w.h.now() + 5 * SEC;
    w.h.advance(10 * SEC);
    await run(w, deliverRow(w, 'participant_events.webcam_on', { at: late }));
    await run(w, deliverRow(w, 'participant_events.webcam_off', { at: early }));
    expect(w.pushes.map((p) => p.attributes.r1_meet_cam)).toEqual([`on:${late}`, `on:${late}`]);
  });

  it('a newer event that lands between the read and the write is written again', async () => {
    const w = await world();
    await run(w, deliverRow(w, 'participant_events.join'));
    const first = w.h.now() + SEC;
    const second = w.h.now() + 2 * SEC;
    const payload = deliverRow(w, 'participant_events.webcam_on', { at: first });
    let injected = false;
    const media = (w.h.deps as { media: { push: (s: string, a: Record<string, string>) => Promise<string> } }).media;
    const push = media.push.bind(media);
    (w.h.deps as { media: unknown }).media = {
      ...media,
      async push(sessionId: string, attributes: Record<string, string>) {
        const answer = await push(sessionId, attributes);
        if (!injected) {
          injected = true;
          deliverRow(w, 'participant_events.webcam_off', { at: second });
        }
        return answer;
      },
    };
    await run(w, payload);
    expect(w.pushes.map((p) => p.attributes.r1_meet_cam)).toEqual([`on:${first}`, `off:${second}`]);
  });

  it('ignores the bot itself, a second human, an unknown participant and a stray bot', async () => {
    const w = await world();
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 101 }));
    expect(await run(w, deliverRow(w, 'participant_events.webcam_on', { participantId: null }))).toMatchObject({ code: 'media_participant_unknown' });
    // A second guest: nobody can be told to be the candidate.
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 102 }));
    expect(await run(w, deliverRow(w, 'participant_events.webcam_off', { participantId: 101 }))).toMatchObject({ code: 'media_not_candidate' });
    expect(await run(w, deliverRow(w, 'participant_events.webcam_off', { participantId: 102 }))).toMatchObject({ code: 'media_not_candidate' });
    const stray = { ...deliverRow(w, 'participant_events.webcam_off'), recall_bot_id: fixtureId() };
    expect(await run(w, stray)).toMatchObject({ receipt: 'ignored', code: 'media_not_current' });
    expect(w.pushes).toEqual([]);
    expect(mediaLines(w)).toEqual([]);
  });

  it('with HR as host in the call, the guest is the candidate and the host is not', async () => {
    const w = await world();
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 201, isHost: true }));
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 202, isHost: false }));
    expect(await run(w, deliverRow(w, 'participant_events.webcam_off', { participantId: 201, isHost: true }))).toMatchObject({ code: 'media_not_candidate' });
    expect(await run(w, deliverRow(w, 'participant_events.webcam_on', { participantId: 202 }))).toMatchObject({ code: 'media_pushed' });
    expect(mediaLines(w)).toEqual(['cam_on']);
  });

  it('the bot\'s own participant (marked join in its in-call bound) is never the candidate', async () => {
    const w = await world();
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 1, isBot: true }));
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 101 }));
    expect(await run(w, deliverRow(w, 'participant_events.webcam_on', { participantId: 1 }))).toMatchObject({ code: 'media_bot_participant' });
    expect(await run(w, deliverRow(w, 'participant_events.webcam_on', { participantId: 101 }))).toMatchObject({ code: 'media_pushed' });
  });

  it('a media event whose join has not arrived waits 5 s, at most 3 times', async () => {
    const w = await world();
    const payload = deliverRow(w, 'participant_events.webcam_on', { participantId: 101 });
    expect(await run(w, payload)).toEqual({ outcome: 'defer', code: 'media_join_pending', delaySeconds: 5 });
    const meta = (deferCount: number) => r1MeetJobMeta({ attempts: 1, maxAttempts: 5, deferCount, deferredAt: iso(w.h.now()), createdAt: iso(w.h.now()) });
    expect(await run(w, payload, meta(3))).toMatchObject({ code: 'media_not_candidate' });
    await run(w, deliverRow(w, 'participant_events.join', { participantId: 101 }));
    expect(await run(w, payload, meta(1))).toMatchObject({ code: 'media_pushed' });
  });

  it('a failed push throws a closed code for the queue to retry, logs once, and touches nothing', async () => {
    const w = await world();
    await run(w, deliverRow(w, 'participant_events.join'));
    const payload = deliverRow(w, 'participant_events.microphone_off');
    w.mode = 'fail';
    await expect(run(w, payload)).rejects.toMatchObject({ code: 'r1_meet_media_push_failed' });
    expect(w.h.db.booking(w.id)!.status).toBe('in_call');
    w.mode = 'ok';
    const retry = r1MeetJobMeta({ attempts: 2, maxAttempts: 5, deferCount: 0, createdAt: iso(w.h.now()) });
    expect(await run(w, payload, retry)).toMatchObject({ code: 'media_pushed' });
    expect(mediaLines(w)).toEqual(['mic_off']);
    // No bridge in the room yet: harmless, the arm's sync covers it.
    w.mode = 'not_found';
    expect(await run(w, deliverRow(w, 'participant_events.microphone_on'))).toMatchObject({ receipt: 'processed', code: 'media_no_bridge' });
    expectClosedLogs(w);
  });

  it('observe pushes the same way; off ignores the event outright', async () => {
    const observe = await world(OBSERVE);
    await run(observe, deliverRow(observe, 'participant_events.join'));
    expect(await run(observe, deliverRow(observe, 'participant_events.webcam_off'))).toMatchObject({ code: 'media_pushed' });
    const off = await world(OFF);
    await run(off, deliverRow(off, 'participant_events.join'));
    expect(await run(off, deliverRow(off, 'participant_events.webcam_off'))).toEqual({ outcome: 'done', receipt: 'ignored', code: 'media_off' });
    expect(off.pushes).toEqual([]);
    expect(mediaLines(off)).toEqual([]);
  });

  it('before the page binds a session the event is only noted', async () => {
    const w = await world(ON, { bind: false });
    await run(w, deliverRow(w, 'participant_events.join'));
    expect(await run(w, deliverRow(w, 'participant_events.webcam_on'))).toMatchObject({ code: 'media_noted' });
    expect(w.pushes).toEqual([]);
    expect(mediaLines(w)).toEqual(['cam_on']);
  });
});

describe('media_sync', () => {
  const runSync = (w: World, arm: number, meta?: R1MeetJobMeta) => {
    const spec = r1MeetJobs.mediaSync(w.id, 0, arm);
    const job = r1MeetMediaSyncDefinition.parse(spec.payload);
    expect(job).not.toBeNull();
    return r1MeetMediaSyncDefinition.run(w.h.deps, job!, meta ?? w.h.meta());
  };

  it('is queued with each arm while the switch is on, never while off', async () => {
    const on = await world(ON, { bind: false });
    expect(on.h.db.tables.job_queue.filter((job) => (job.payload as { kind: string }).kind === 'media_sync')).toHaveLength(1);
    const off = await world(OFF, { bind: false });
    expect(off.h.db.tables.job_queue.filter((job) => (job.payload as { kind: string }).kind === 'media_sync')).toHaveLength(0);
  });

  it('waits for the bound session and the bridge, then pushes what is known', async () => {
    const waiting = await world(ON, { bind: false });
    const arm = waiting.h.db.booking(waiting.id)!.ticket_arms as number;
    expect(await runSync(waiting, arm)).toEqual({ outcome: 'defer', code: 'media_sync_waiting', delaySeconds: 8 });

    const w = await world();
    const bound = w.h.db.booking(w.id)!.ticket_arms as number;
    await run(w, deliverRow(w, 'participant_events.join'));
    w.mode = 'not_found';
    expect(await runSync(w, bound)).toMatchObject({ code: 'media_nothing_known' });
    await run(w, deliverRow(w, 'participant_events.webcam_on'));
    expect(await runSync(w, bound)).toEqual({ outcome: 'defer', code: 'media_sync_waiting', delaySeconds: 8 });
    w.mode = 'ok';
    expect(await runSync(w, bound)).toMatchObject({ code: 'media_synced' });
    expect(w.pushes.at(-1)!.attributes.r1_meet_cam).toMatch(/^on:\d+$/);
    // Another arm's sync ends at once.
    expect(await runSync(w, bound + 1)).toMatchObject({ receipt: 'ignored', code: 'superseded' });
    // Past the deferral bound it gives up quietly.
    w.mode = 'not_found';
    const late = r1MeetJobMeta({ attempts: 1, maxAttempts: 10, deferCount: 30, deferredAt: iso(w.h.now()), createdAt: iso(w.h.now()) });
    expect(await runSync(w, bound, late)).toMatchObject({ receipt: 'ignored', code: 'media_sync_gave_up' });
    expectClosedLogs(w);
  });
});

// ── D2: the durable goodbye line (the lost-outcome-post fallback) ───────────

describe('the media goodbye lines in the transcript', () => {
  it('are the worker END_LINES, word for word', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const py = readFileSync(path.resolve(here, '../../../voice-livekit/r1_meet_media.py'), 'utf8').replace(/\r\n/g, '\n');
    const block = py.slice(py.indexOf('END_LINES = {'), py.indexOf('}', py.indexOf('END_LINES = {')));
    const entries = [...block.matchAll(/"(cam|mic)": \(([\s\S]*?)\),/g)].map((m) => [
      m[1],
      [...m[2]!.matchAll(/"([^"]*)"/g)].map((x) => x[1]).join(''),
    ]);
    expect(Object.fromEntries(entries)).toEqual({ cam: R1_MEET_MEDIA_END_LINES[0], mic: R1_MEET_MEDIA_END_LINES[1] });
  });

  it('are looked up on the bot rows of that session only, and any failure is a closed db error', async () => {
    const calls: unknown[][] = [];
    let rows: unknown = [];
    const builder: Record<string, unknown> = {};
    for (const op of ['select', 'eq', 'in']) builder[op] = (...args: unknown[]) => { calls.push([op, ...args]); return builder; };
    builder.limit = async (n: number) => { calls.push(['limit', n]); return { data: rows, error: null }; };
    const client = { from: (table: string) => { calls.push(['from', table]); return builder; } };
    const ports = createR1MeetMediaPorts(client as never);
    const session = fixtureId();
    expect(await ports.mediaEndSpoken(session)).toBe(false);
    expect(calls).toEqual([
      ['from', 'transcript_turns'],
      ['select', 'turn_index'],
      ['eq', 'session_id', session],
      ['eq', 'speaker', 'bot'],
      ['in', 'text', [...R1_MEET_MEDIA_END_LINES]],
      ['limit', 1],
    ]);
    rows = [{ turn_index: 7 }];
    expect(await ports.mediaEndSpoken(session)).toBe(true);
    rows = null;
    await expect(ports.mediaEndSpoken(session)).rejects.toMatchObject({ code: 'r1_meet_db_error' });
  });
});
