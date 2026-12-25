/**
 * No time pressure (orchestrator rulings 2026-12-25, R2.5; design notime v1 4.3, A19; attack M3; R5 (h)):
 * the Recall bot's recording timer for a Meet booking.
 *
 *   - a booking whose JOB has a live structured bot attached when the Recall bot is created gets
 *     `automatic_leave.in_call_recording_timeout` 5400 (90 minutes) and NOTHING ELSE in the create
 *     body differs from today's;
 *   - every other R1 Meet bot (a job with no structured bot, a bot detached before, a structured bot
 *     on another job) sends exactly today's body (the value pinned by r1-meet-bot-flow.test.ts,
 *     2700 s), and the default profile keeps 2700 / 45 minutes;
 *   - 5400 s is longer than the structured worker's residency (STRUCTURED_RESIDENCY_SECONDS, R1.10)
 *     plus its no-show wait, so the Meet call never ends before the worker does.
 *
 * Driven through `ensureBot` with the REAL Recall client over the fake (r1-meet-harness.ts), as
 * r1-meet-bot-flow.test.ts does; the store is the real `createR1MeetStore` over the PostgREST double.
 *
 * Which tests wait for the new API (fail on main 8b6f4fee8, by design): every test whose name starts
 * with "NEW:". Every other test states a rule that holds today and must keep holding.
 *
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 *  ASSUMED NAMES AND SHAPES (the rulings fix the timer and "nothing else differs"; how the flow learns
 *  that the booking's job has a structured bot is the builder's choice)
 *
 *  R1. "The job has a structured bot attached" is set up in the Meet fake database the way production
 *      holds it (0233): the booking's Ashby application link carries `external_job_id` = JOB; a live
 *      `ashby_job_mappings` row for JOB; a live structured bot in `r1_bots`; a live (not detached)
 *      `r1_bot_job_attachments` row of that bot on JOB; and the booking's round tied to the bot
 *      (`r1_bot_id`, `r1_bot_tie_source: 'job'`), as attach and the booking-time tie leave it. The
 *      tables the Meet fake does not declare are created here when missing. Whatever the builder
 *      reads (a table, the round's tie, or an RPC double added to the fake) must answer from these
 *      rows. Reconcile here if the builder's fake reads another table.
 *  R2. The structured switches are on (R1_STRUCTURED_BUILDER, R1_STRUCTURED_INTERVIEWS).
 *  R3. The worker residency is the literal line `STRUCTURED_RESIDENCY_SECONDS = 4680.0` in
 *      app/voice-livekit/r1_structured_session.py (R1.10, design 9 "as literal lines").
 * ═════════════════════════════════════════════════════════════════════════════════════════════
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import { buildR1MeetCreateBotRequest } from '../lib/r1/meet/recall-bot.js';
import { R1_MEET_DEFAULT_PROFILE_ID, getR1MeetProfile } from '../lib/r1/meet/profiles.js';
import { MEET_URL, REALTIME_URL, createR1MeetHarness, fixtureId, type R1MeetHarness } from './support/r1-meet-harness.js';

type Row = Record<string, any>;

const STRUCTURED_BOT = '7a000000-0000-4000-8000-0000000000e1';
const STRUCTURED_VERSION = '7b000000-0000-4000-8000-0000000000e1';
const JOB = 'ashby-job-structured-notime';
const OTHER_JOB = 'ashby-job-roleplay-notime';
const here = path.dirname(fileURLToPath(import.meta.url));
const VOICE = path.resolve(here, '../../../voice-livekit');

/** Today's exact create body (r1-meet-bot-flow.test.ts `happyBody`): only `metadata.booking_id` names the booking. */
function todaysBody(bookingId: string, startAt: string): Record<string, any> {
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
    recording_config: {
      transcript: null,
      video_mixed_mp4: null,
      meeting_metadata: null,
      participant_events: {},
      start_recording_on: 'participant_join',
      retention: { type: 'timed', hours: 1 },
      realtime_endpoints: [
        { type: 'webhook', url: REALTIME_URL, events: ['participant_events.join', 'participant_events.leave'] },
      ],
    },
    chat: {
      on_bot_join: {
        send_to: 'everyone',
        message: 'Lexy is an AI interviewer from Interview Kickstart. This call is recorded.',
        pin: true,
      },
      on_participant_join: {
        message: 'Lexy is an AI interviewer from Interview Kickstart. This call is recorded.',
        exclude_host: false,
      },
    },
    metadata: { booking_id: bookingId, profile: 'r1_dex_sales' },
  };
}
/** Today's body with the one structured difference (R2.5). */
function structuredBody(bookingId: string, startAt: string): Record<string, any> {
  const body = todaysBody(bookingId, startAt);
  body.automatic_leave.in_call_recording_timeout = 5400;
  return body;
}

function tablesOf(h: R1MeetHarness): Record<string, Row[]> {
  return h.db.tables as unknown as Record<string, Row[]>;
}

/** R1: the booking's job is `job`; a live structured bot is attached to `attachedJob` (detached when asked). */
function markJob(h: R1MeetHarness, bookingId: string, opts: { job: string; attachedJob?: string | null; detached?: boolean; tieRound?: boolean }): void {
  const t = tablesOf(h);
  const booking = h.db.booking(bookingId)!;
  const link = t.ashby_application_links!.find((l) => l.external_application_id === booking.ashby_application_id);
  expect(link, 'harness: the booking has no application link').toBeDefined();
  link!.external_job_id = opts.job;
  for (const name of ['r1_bots', 'r1_bot_versions', 'r1_bot_job_attachments']) t[name] ??= [];
  t.ashby_job_mappings!.push({
    id: fixtureId(), provider: 'ashby', external_job_id: opts.job, mapping_kind: 'r1_interview', kind: 'r1_interview', status: 'enabled',
    label: 'Job', role_id: null, archived_at: null, created_at: '2029-12-01T00:00:00.000Z',
  });
  const attachedJob = opts.attachedJob === undefined ? opts.job : opts.attachedJob;
  if (attachedJob === null) return;
  if (!t.r1_bots!.some((b) => b.id === STRUCTURED_BOT)) {
    t.r1_bots!.push({
      id: STRUCTURED_BOT, name: 'Applied AI screen', bot_type: 'structured', status: 'live', owner_id: fixtureId(), max_minutes: 30,
      role_name: 'Applied AI Engineer', latest_version_id: STRUCTURED_VERSION, archived_at: null,
      created_at: '2029-12-01T00:00:00.000Z', updated_at: '2029-12-01T00:00:00.000Z',
    });
    t.r1_bot_versions!.push({ id: STRUCTURED_VERSION, bot_id: STRUCTURED_BOT, version: 1, created_at: '2029-12-01T00:00:00.000Z' });
  }
  t.r1_bot_job_attachments!.push({
    id: fixtureId(), bot_id: STRUCTURED_BOT, provider: 'ashby', external_job_id: attachedJob, job_label: 'Job',
    attached_by: null, attached_at: '2029-12-01T00:00:00.000Z',
    detached_at: opts.detached ? '2029-12-02T00:00:00.000Z' : null, detached_by: null,
  });
  if (opts.tieRound !== false && attachedJob === opts.job && !opts.detached) {
    const round = t.interview_rounds!.find((r) => r.id === booking.round_id);
    expect(round, 'harness: the booking has no round').toBeDefined();
    Object.assign(round!, { r1_bot_id: STRUCTURED_BOT, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: 'job' });
  }
}

async function pendingBooking(h: R1MeetHarness) {
  const created = await h.createBooking({ eventId: fixtureId() });
  h.timeline.length = 0;
  h.requests.length = 0;
  h.logs.length = 0;
  return { id: created.bookingId, startAt: () => h.db.booking(created.bookingId)!.start_at as string };
}
const createBodies = (h: R1MeetHarness) => h.requests.filter((r) => r.op === 'create').map((r) => r.body as Record<string, any>);

beforeEach(() => {
  vi.stubEnv('R1_STRUCTURED_BUILDER', 'on');
  vi.stubEnv('R1_STRUCTURED_INTERVIEWS', 'on');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('every other R1 Meet bot keeps today\'s body (R2.5)', () => {
  it('the default profile keeps 2700 s and 45 minutes', () => {
    const profile = getR1MeetProfile(R1_MEET_DEFAULT_PROFILE_ID)!;
    expect(profile.maxCallMinutes).toBe(45);
    expect(profile.automaticLeave.inCallRecordingTimeoutSec).toBe(2700);
    const built = buildR1MeetCreateBotRequest(
      R1_MEET_DEFAULT_PROFILE_ID,
      { bookingId: '7e000000-0000-4000-8000-0000000000e1', meetingUrl: MEET_URL, slotStart: '2030-01-02T10:00:00.000Z' },
      { realtimeWebhookUrl: REALTIME_URL, botNameOverride: null, googleLoginGroupId: null },
    );
    expect(built.ok).toBe(true);
    if (built.ok) expect(built.body.automatic_leave?.in_call_recording_timeout).toBe(2700);
  });

  it('a booking whose job has no structured bot sends exactly today\'s body', async () => {
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    markJob(h, b.id, { job: OTHER_JOB, attachedJob: null });
    await ensureBot(h.deps, b.id, h.meta());
    const [body] = createBodies(h);
    expect(body).toEqual(todaysBody(b.id, b.startAt()));
  });

  it('a booking with no job at all (today\'s harness booking) sends exactly today\'s body', async () => {
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    await ensureBot(h.deps, b.id, h.meta());
    expect(createBodies(h)[0]).toEqual(todaysBody(b.id, b.startAt()));
  });

  it('a structured bot detached from the job before the Recall bot is created: today\'s body', async () => {
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    markJob(h, b.id, { job: JOB, detached: true });
    await ensureBot(h.deps, b.id, h.meta());
    expect(createBodies(h)[0]).toEqual(todaysBody(b.id, b.startAt()));
  });

  it('a structured bot attached to ANOTHER job: today\'s body', async () => {
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    markJob(h, b.id, { job: OTHER_JOB, attachedJob: JOB });
    await ensureBot(h.deps, b.id, h.meta());
    expect(createBodies(h)[0]).toEqual(todaysBody(b.id, b.startAt()));
  });
});

describe('a booking whose job has a structured bot attached (R2.5)', () => {
  it('NEW: in_call_recording_timeout is 5400 and nothing else in the create body differs from today\'s', async () => {
    const h = createR1MeetHarness();
    const b = await pendingBooking(h);
    markJob(h, b.id, { job: JOB });
    await expect(ensureBot(h.deps, b.id, h.meta())).resolves.toMatchObject({ outcome: 'done' });
    const bodies = createBodies(h);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.automatic_leave.in_call_recording_timeout).toBe(5400);
    expect(bodies[0]).toEqual(structuredBody(b.id, b.startAt()));
  });

  it('NEW: the same for a public-page booking whose application belongs to the job', async () => {
    const h = createR1MeetHarness();
    const created = h.createPublicBooking();
    h.requests.length = 0;
    markJob(h, created.bookingId, { job: JOB });
    await ensureBot(h.deps, created.bookingId, h.meta());
    const [body] = createBodies(h);
    expect(body).toEqual(structuredBody(created.bookingId, h.db.booking(created.bookingId)!.start_at as string));
  });

  it('the name heuristic stays inert at 5400: it activates after 7200 s > 900 not-recording + 5400 recording', () => {
    const body = structuredBody('7e000000-0000-4000-8000-0000000000e2', '2030-01-02T10:00:00.000Z');
    const leave = body.automatic_leave;
    expect(leave.bot_detection.using_participant_names.activate_after)
      .toBeGreaterThan(leave.in_call_not_recording_timeout + leave.in_call_recording_timeout);
  });

  it('NEW: 5400 s outlasts the structured worker: STRUCTURED_RESIDENCY_SECONDS plus the no-show wait', () => {
    const session = readFileSync(path.join(VOICE, 'r1_structured_session.py'), 'utf8');
    const residency = /^STRUCTURED_RESIDENCY_SECONDS\s*(?::\s*float\s*)?=\s*([0-9]+(?:\.[0-9]+)?)\s*$/m.exec(session);
    expect(residency, 'STRUCTURED_RESIDENCY_SECONDS not found in r1_structured_session.py').not.toBeNull();
    expect(Number(residency![1])).toBe(4680);
    const noShow = /^NO_SHOW_SECONDS\s*=\s*([\d.]+)\s*$/m.exec(readFileSync(path.join(VOICE, 'r1_session.py'), 'utf8'));
    expect(noShow, 'NO_SHOW_SECONDS not found in r1_session.py').not.toBeNull();
    expect(5400).toBeGreaterThan(Number(residency![1]) + Number(noShow![1]));
  });
});
