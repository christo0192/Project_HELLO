/** Manage commands over the real strict stores and injected vendor transports; no live calls. */
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { bookR1PublicInterview } from '../lib/r1/meet/public/book.js';
import { readR1PublicManage, moveR1PublicBooking, cancelR1PublicBooking, reconsentR1PublicBooking,
  type R1PublicManageDeps } from '../lib/r1/meet/public/manage.js';
import { r1PublicError, r1PublicMoved, r1PublicRefusalCode } from '../lib/r1/meet/public/http.js';
import { R1_PUBLIC_MOVE_CODES, R1_PUBLIC_CANCEL_CODES, R1_PUBLIC_RECONSENT_CODES } from '../lib/r1/meet/public/store.js';
import { mintR1MeetGridToken, r1MeetManageTokenDigest, r1MeetThrottleDigest, R1_MEET_MANAGE_IP_LIMIT } from '../lib/r1/meet/public/tokens.js';
import { runR1MeetCalendarSync } from '../lib/r1/meet/calendar-sync.js';
import { ensureBot } from '../lib/r1/meet/bot-flow.js';
import { r1MeetJobs, r1MeetJobMeta } from '../lib/r1/meet/jobs.js';
import type { R1MeetFlowDeps } from '../lib/r1/meet/recall-actions.js';
import { fixtureId } from './support/r1-meet-harness.js';
import { createR1MeetPublicBookingWorld, type R1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';

const READ = 'r1_meet_public_manage_read', MOVE = 'r1_meet_public_move_booking', CANCEL = 'r1_meet_public_cancel_booking';
const CONSENT = 'r1_meet_public_reconsent', THROTTLE = 'r1_meet_public_throttle_hit', REPLACE = 'r1_meet_set_bot';
const ok = (data: unknown) => ({ data, error: null });
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));
async function fixture(withBot = false) {
  const w = createR1MeetPublicBookingWorld(), guard = w.installNetworkTripwire();
  cleanups.push(() => { guard.restore(); expect(guard.hits()).toBe(0); });
  const b = await w.seedManaged(withBot);
  let active = true;
  const deps: R1PublicManageDeps = { db: w.client as any, config: w.publicConfig, source: w.source,
    now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep, active: () => active,
    log: w.log, recall: w.recall, enqueue: w.enqueue };
  const consent = () => ({ template_version: w.template.version, consents: [...w.template.required_consents], in_india: true });
  const moveBody = () => ({ token: b.token, slot_start: '2030-01-01T06:30:00.000Z', grid_token: mintR1MeetGridToken(w.now() - 3500, w.source)! });
  const run = (action: 'read' | 'move' | 'cancel' | 'consent', body?: unknown) => {
    const defaults = { read: { token: b.token }, move: moveBody(), cancel: { token: b.token, withdraw_consent: false },
      consent: { token: b.token, consent: consent() } };
    return ({ read: readR1PublicManage, move: moveR1PublicBooking, cancel: cancelR1PublicBooking, consent: reconsentR1PublicBooking })[action](deps,
      { body: body === undefined ? defaults[action] : body, startedAt: w.monotonicNow(), ip: '192.0.2.87', userAgent: 'world-browser' });
  };
  const calls = (name: string) => w.db.calls.filter((c) => c.name === name);
  const off = () => { active = false; };
  const recovery = () => expect(w.queue).toEqual([r1MeetJobs.ensureBot(b.row.id)]);
  return { w, b, deps, run, calls, off, recovery, consent, moveBody };
}
type Harness = Awaited<ReturnType<typeof fixture>>;
function flowOf(w: R1MeetPublicBookingWorld): R1MeetFlowDeps {
  return { store: w.runtime, recall: w.recall, enqueue: w.enqueue, now: w.now, log: w.log, ticketSource: w.source,
    config: { dailyBotCap: 20, botNameOverride: null, armAtCreate: false, bridgePageUrl: 'https://world.example.invalid/candidate/r1/meet',
      recallRealtimeWebhookUrl: 'https://world.example.invalid/api/webhooks/recall/realtime', recall: { googleLoginGroupId: null }, serviceUserId: w.staffId, multiHumanPolicy: 'observe' },
    calendar: { store: w.calendar, google: () => ({ ...w.google, meetMode: 'calendar' }), ashby: () => w.ashby, publicConfig: () => w.publicConfig } };
}
/** The queued ensure_bot, run by the existing worker code: a new bot for the persisted (old) slot. */
async function converge(h: Harness) {
  h.recovery();
  const before = new Set(h.w.recallFake.bots.keys());
  await expect(ensureBot(flowOf(h.w), h.b.row.id, { deferCount: 0, deferredAt: null })).resolves.toMatchObject({ outcome: 'done' });
  const fresh = [...h.w.recallFake.bots.keys()].filter((id) => !before.has(id));
  expect(fresh).toHaveLength(1);
  expect(h.b.row).toMatchObject({ status: 'bot_scheduled', recall_bot_id: fresh[0], start_at: h.b.input.startAt, meet_url: h.b.input.meetUrl });
}
/** Exactly one replace landed: one generation, no bot, back to pending, slot unchanged. */
function replacedOnce(h: Harness, version: number) {
  expect(h.b.row).toMatchObject({ status: 'pending', recall_bot_id: null, version: version + 1, key_attempt: 0, start_at: h.b.input.startAt });
}
function setStatus(h: Harness, status: string) {
  h.b.row.status = status;
  h.b.row.reason = ({ pending: 'eligible', blocked: 'bot_cap_reached', bot_scheduled: 'eligible', bot_joining: 'eligible',
    human_present: 'eligible', in_call: 'eligible', completed: 'attempt_settled', cancelled: 'candidate_cancelled', failed: 'bot_fatal', drained: 'flag_off' } as Record<string, string>)[status];
  h.b.row.recall_bot_id = ['bot_scheduled', 'bot_joining', 'human_present', 'in_call'].includes(status) ? h.b.botId ?? fixtureId() : null;
}
function otherBooking(h: Harness, startAt: string, endAt: string) {
  const candidate = h.w.db.seedCandidate({ id: fixtureId() });
  const round = h.w.db.addRound({ candidate_id: candidate.id });
  return h.w.db.seedPublicBooking({ id: fixtureId(), candidate_id: candidate.id, round_id: round.id, start_at: startAt, end_at: endAt });
}
function noRelease(h: Harness) {
  expect(h.w.recallFake.calls).toEqual([]); expect(h.calls(REPLACE)).toEqual([]); expect(h.calls(MOVE)).toEqual([]);
}
function safe(h: Harness, answer: unknown) {
  const text = inspect([answer, h.w.logs, h.w.audits, h.w.queue, h.w.db.tables.interview_round_consents, h.w.db.tables.job_queue], { depth: null });
  for (const marker of [h.b.token, h.b.digest, h.w.typed.name, h.w.typed.email, h.w.typed.phone, h.w.onFile.email, h.b.input.meetUrl]) expect(text).not.toContain(marker);
  expect(h.w.googleFake.calls).toEqual([]); expect(h.w.ashbyCalls).toEqual([]);
}

describe('digest authentication, projection, privacy floor and shared throttle', () => {
  it.each(['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'])('projects %s to exactly seven fields', async (status) => {
    const h = await fixture(); setStatus(h, status); h.b.row.move_count = 3;
    Object.assign(h.deps, { config: { ...h.deps.config, maxMoves: 1 } });
    const result = await h.run('read');
    expect(result).toEqual({ status: 200, headers: { 'Cache-Control': 'no-store' }, body: {
      state: ['bot_joining', 'human_present', 'in_call'].includes(status) ? 'in_progress' : 'booked',
      start_at: h.b.row.start_at, end_at: h.b.row.end_at, can_move: false,
      can_cancel: !['bot_joining', 'human_present', 'in_call'].includes(status), moves_left: 0, consent_current: true } });
    expect(h.w.db.calls.map((c) => c.name)).toEqual([THROTTLE, THROTTLE, READ]); safe(h, result);
  });
  it.each(['unknown', 'expired', 'completed', 'cancelled', 'failed', 'drained', 'wrong source', 'rotated'])('%s has identical floored not_found', async (cause) => {
    const h = await fixture();
    if (cause === 'unknown' || cause === 'rotated') h.b.row.manage_token_digest = 'b'.repeat(64);
    else if (cause === 'wrong source') Object.assign(h.b.row, { source: 'ashby', ashby_interview_event_id: fixtureId(),
      ashby_schedule_id: fixtureId(), ashby_scheduled_by_user_id: fixtureId(), google_calendar_event_id: null,
      calendar_state: null, invite_sent_at: null, public_request_id: null, manage_token_digest: null });
    else if (cause === 'expired') h.w.advance(Date.parse(h.b.row.end_at) - h.w.now());
    else setStatus(h, cause);
    const start = h.w.monotonicNow(); const result = await h.run('read');
    expect(result).toEqual(r1PublicError('not_found')); expect(h.w.monotonicNow() - start).toBe(2000); safe(h, result);
  });
  it.each(['read', 'move', 'cancel', 'consent'] as const)('%s disabled before malformed input or DB', async (action) => {
    const h = await fixture(); h.off(); delete h.w.source['WORKER_CONTEXT_SECRET'];
    expect(await h.run(action, null)).toEqual(r1PublicError('booking_disabled')); expect(h.w.db.calls).toEqual([]);
  });
  it.each(['read', 'move', 'cancel', 'consent'] as const)('%s malformed token400 versus missing key503', async (action) => {
    const h = await fixture();
    const valid = action === 'move' ? h.moveBody() : action === 'cancel' ? { token: h.b.token, withdraw_consent: false }
      : action === 'consent' ? { token: h.b.token, consent: h.consent() } : { token: h.b.token };
    expect(await h.run(action, { ...valid, token: h.w.typed.email })).toEqual(r1PublicError('invalid_request'));
    delete h.w.source['WORKER_CONTEXT_SECRET'];
    expect(await h.run(action, valid)).toEqual(r1PublicError('temporarily_unavailable')); expect(h.w.db.calls).toEqual([]);
  });
  it('all four commands spend the same IP bucket then the same token bucket: first10 admitted, 11 has zero state reads', async () => {
    const h = await fixture();
    for (let i = 0; i < 10; i++) {
      const action = (['read', 'move', 'consent', 'cancel'] as const)[i % 4]!;
      const body = action === 'move' ? { ...h.moveBody(), slot_start: h.b.row.start_at }
        : action === 'consent' ? { token: h.b.token, consent: { ...h.consent(), in_india: false } }
        : action === 'cancel' ? { token: h.b.token, withdraw_consent: false } : { token: h.b.token };
      expect((await h.run(action, body)).status).not.toBe(503);
    }
    const before = h.w.db.calls.length;
    expect(await h.run('read')).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.w.db.calls.slice(before).map((c) => c.name)).toEqual([THROTTLE, THROTTLE]);
    const args = h.calls(THROTTLE).map((c) => c.args!);
    // Alternating single-key calls: the client IP's manage bucket first, then the token's.
    const ip = r1MeetThrottleDigest('manage_ip', '192.0.2.87', h.w.source)!;
    const token = r1MeetThrottleDigest('manage', h.b.digest, h.w.source)!;
    expect(args.map((a) => a.p_keys)).toEqual(Array.from({ length: 11 }, () => [[ip], [token]]).flat());
    expect(args[0]).toMatchObject({ p_limits: [R1_MEET_MANAGE_IP_LIMIT], p_window_sec: 3600 });
    expect(args[1]).toMatchObject({ p_limits: [10], p_window_sec: 3600 });
    const hits = (key: string) => h.w.db.tables.r1_meet_public_throttle.find((r) => r.key_digest === key)!.hits;
    expect(hits(ip)).toBe(11); expect(hits(token)).toBe(11);
  });
  it('S06-DRK-3: random well-formed tokens from one IP stop at its manage bucket: no token row, no read', async () => {
    const h = await fixture();
    const answers: number[] = [];
    for (let i = 0; i < R1_MEET_MANAGE_IP_LIMIT + 5; i++) {
      answers.push((await h.run('read', { token: Buffer.alloc(32, i + 40).toString('base64url') })).status);
    }
    expect(answers.slice(0, R1_MEET_MANAGE_IP_LIMIT).every((status) => status === 404)).toBe(true);
    expect(answers.slice(R1_MEET_MANAGE_IP_LIMIT)).toEqual(Array(5).fill(503));
    expect(h.calls(READ)).toHaveLength(R1_MEET_MANAGE_IP_LIMIT);
    // One IP row plus one row per admitted token: the five over-limit tokens wrote nothing.
    expect(h.w.db.tables.r1_meet_public_throttle).toHaveLength(1 + R1_MEET_MANAGE_IP_LIMIT);
    expect(h.w.db.tables.r1_meet_public_throttle.find((r) => r.key_digest === r1MeetThrottleDigest('manage_ip', '192.0.2.87', h.w.source))!.hits)
      .toBe(R1_MEET_MANAGE_IP_LIMIT + 5);
  });
  it.each(['throw', 'driver', 'invalid', 'drift'])('throttle %s stops before any state read', async (mode) => {
    const h = await fixture(); h.w.scriptRpc(THROTTLE, mode === 'throw' ? new Error(h.w.typed.email)
      : mode === 'driver' ? { data: null, error: { code: '08006', message: h.w.typed.name } } : ok(mode === 'invalid'
        ? { status: 'invalid_request', field: 'keys' } : { status: 'unexpected', secret: h.b.token }));
    const result = await h.run('cancel'); expect(result).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.w.db.calls.map((c) => c.name)).toEqual([THROTTLE]); safe(h, result);
  });
  it.each([1999, 2000, 7000])('floor only sleeps the remaining time after %i ms', async (elapsed) => {
    const h = await fixture(); h.w.scriptRpc(READ, async () => { h.w.advance(elapsed); return ok({ status: 'not_found' }); });
    expect(await h.run('read')).toEqual(r1PublicError('not_found'));
    expect(h.w.sleeps).toEqual(elapsed < 2000 ? [2000 - elapsed] : []);
  });
});

describe('move validates grid and capacity before Recall', () => {
  it.each([false, true])('moves with bot=%s using SQL jobs only, same Meet URL', async (withBot) => {
    const h = await fixture(withBot), meet = h.b.row.meet_url, oldVersion = h.b.row.version;
    const result = await h.run('move');
    expect(result).toEqual({ status: 200, headers: { 'Cache-Control': 'no-store' }, body: {
      status: 'moved', start_at: '2030-01-01T06:30:00.000Z', end_at: '2030-01-01T07:15:00.000Z' } });
    expect(h.b.row.meet_url).toBe(meet); expect(h.b.row.move_count).toBe(1); expect(h.b.row.version).toBe(oldVersion + (withBot ? 2 : 1));
    expect(h.w.queue).toEqual([]); expect(h.calls(MOVE)).toHaveLength(1);
    expect(h.calls(MOVE)[0]!.args).toMatchObject({ p_expected_version: oldVersion + (withBot ? 1 : 0), p_start_at: result.body.start_at,
      p_end_at: result.body.end_at, p_slot_seats: 2, p_public_day_limit: 20, p_bot_day_limit: 20 });
    if (withBot) {
      expect(h.calls(REPLACE)[0]!.args).toMatchObject({ p_action: 'replace', p_expected_version: oldVersion, p_expected_key_attempt: 0 });
      expect(h.w.timeline.indexOf('db:public_capacity')).toBeLessThan(h.w.timeline.indexOf('recall:GET'));
      expect(h.w.timeline.indexOf('recall:DELETE')).toBeLessThan(h.w.timeline.indexOf('db:set_bot:replace'));
      expect(h.w.timeline.indexOf('db:set_bot:replace')).toBeLessThan(h.w.timeline.indexOf('db:public_move_booking'));
    } else expect(h.w.db.calls.filter((c) => c.kind === 'from')).toEqual([]);
    expect(h.w.db.jobs().some((j) => j.payload.kind === 'calendar_sync' && j.payload.op === 'move')).toBe(true); safe(h, result);
  });
  it.each(['gone', 'ended'])('%s bot is safely replaced and moved', async (state) => {
    const h = await fixture(true);
    if (state === 'gone') h.w.recallFake.bots.delete(h.b.botId!); else h.w.recallFake.setStatus(h.b.botId!, 'done');
    expect((await h.run('move')).status).toBe(200); expect(h.calls(REPLACE)).toHaveLength(1);
    expect(h.w.recallFake.calls.map((c) => c.method)).toEqual(['GET']);
  });
  it.each(['dispatched', 'DELETE405 race', 'Recall failure'])('%s never calls leaveCall, replace or move', async (state) => {
    const h = await fixture(true);
    if (state === 'dispatched') h.w.recallFake.markDispatched(h.b.botId!);
    if (state === 'DELETE405 race') h.w.recallFake.bots.get(h.b.botId!)!.dispatched = true;
    if (state === 'Recall failure') h.w.recallFake.failNext(503);
    expect(await h.run('move')).toEqual(r1PublicError(state === 'Recall failure' ? 'temporarily_unavailable' : 'move_not_allowed'));
    expect(h.w.recallFake.calls.some((c) => c.path.includes('leave_call'))).toBe(false);
    expect(h.calls(REPLACE)).toEqual([]); expect(h.calls(MOVE)).toEqual([]); expect(h.w.queue).toEqual([]);
  });
  it.each(['off grid', 'full slot', 'day full', 'admits false', 'missing own interval', 'missing own day'])('%s refuses before release', async (state) => {
    const h = await fixture(true), body = h.moveBody();
    if (state === 'off grid') body.slot_start = '2030-01-01T06:31:00.000Z';
    if (state === 'full slot') for (let i = 0; i < 2; i++) otherBooking(h, body.slot_start, '2030-01-01T07:15:00.000Z');
    if (state === 'day full') Object.assign(h.deps, { config: { ...h.deps.config, slot: { ...h.deps.config.slot, publicDailyCap: 1 } } });
    if (state === 'day full') otherBooking(h, '2030-01-01T10:00:00.000Z', '2030-01-01T10:45:00.000Z');
    if (state === 'admits false') h.w.db.settings.admits = false;
    if (state.startsWith('missing own')) h.w.scriptRpc('r1_meet_public_capacity', async (_a, next) => {
      const result = await next(); const data = result.data as any;
      if (state === 'missing own interval') data.intervals = []; else data.day_counts = [];
      return result;
    });
    const result = await h.run('move', body);
    expect(result).toEqual(r1PublicError(state.startsWith('missing own') ? 'temporarily_unavailable' : 'slot_unavailable'));
    noRelease(h);
  });
  it.each([false, true])('S06-WEB-2: the slot already held replays 200 moved and changes nothing (no moves left=%s)', async (exhausted) => {
    const h = await fixture(true), body = { ...h.moveBody(), slot_start: h.b.row.start_at };
    if (exhausted) h.b.row.move_count = h.w.publicConfig.maxMoves;
    const before = { ...h.b.row };
    const result = await h.run('move', body);
    expect(result).toEqual(r1PublicMoved({ start_at: h.b.row.start_at, end_at: h.b.row.end_at }));
    expect(h.b.row).toEqual(before); noRelease(h); expect(h.calls('r1_meet_public_capacity')).toEqual([]);
    expect(h.w.queue).toEqual([]); safe(h, result);
  });
  it('discounts exactly one duplicate equal interval for an overlapping new slot', async () => {
    const h = await fixture(true);
    for (let i = 0; i < 2; i++) otherBooking(h, h.b.row.start_at, h.b.row.end_at);
    expect(await h.run('move')).toEqual(r1PublicError('slot_unavailable')); noRelease(h);
  });
  it('one other equal interval stays counted; own old-day count alone is removed', async () => {
    const h = await fixture(true); otherBooking(h, h.b.row.start_at, h.b.row.end_at);
    Object.assign(h.deps, { config: { ...h.deps.config, slot: { ...h.deps.config.slot, publicDailyCap: 2 } } });
    expect((await h.run('move')).status).toBe(200);
  });
  it('does not discount a different target day', async () => {
    const h = await fixture(true); Object.assign(h.deps, { config: { ...h.deps.config, slot: { ...h.deps.config.slot, publicDailyCap: 1 } } });
    otherBooking(h, '2030-01-02T10:00:00.000Z', '2030-01-02T10:45:00.000Z');
    expect(await h.run('move', { ...h.moveBody(), slot_start: '2030-01-02T06:30:00.000Z' })).toEqual(r1PublicError('slot_unavailable')); noRelease(h);
  });
  it.each([-1, 0, 1])('cutoff boundary offset %ims', async (offset) => {
    const h = await fixture(true); h.w.advance(Date.parse(h.b.row.start_at) - 30 * 60000 - h.w.now() + offset);
    const result = await h.run('move', { ...h.moveBody(), slot_start: '2030-01-01T08:00:00.000Z' });
    expect(result.status).toBe(offset < 0 ? 200 : 409); if (offset >= 0) noRelease(h);
  });
  it.each([0, 1, 2])('maxMoves=%i under current move_count=1', async (maxMoves) => {
    const h = await fixture(true); h.b.row.move_count = 1; Object.assign(h.deps, { config: { ...h.deps.config, maxMoves } });
    expect((await h.run('move')).status).toBe(maxMoves > 1 ? 200 : 409); if (maxMoves <= 1) noRelease(h);
  });
  it.each(['bad MAC', 'young', 'expired', 'future'])('move grid %s shares booking age semantics', async (state) => {
    const h = await fixture(true), body = h.moveBody();
    const offset = state === 'young' ? -2999 : state === 'expired' ? -1800001 : state === 'future' ? 1 : -3500;
    body.grid_token = mintR1MeetGridToken(h.w.now() + offset, h.w.source)!;
    if (state === 'bad MAC') { const at = body.grid_token.length - 10;
      body.grid_token = body.grid_token.slice(0, at) + (body.grid_token[at] === 'A' ? 'B' : 'A') + body.grid_token.slice(at + 1); }
    const result = await h.run('move', body);
    // S06-WEB-3: a well-formed token the server cannot verify reloads the grid like an expired one.
    expect(result).toEqual(r1PublicError(state === 'young' ? 'not_found' : 'slot_unavailable'));
    if (state === 'young') expect(h.w.monotonicNow()).toBe(2000); noRelease(h);
  });
  it.each([3000, 1800000])('grid age exact boundary %i is admitted', async (age) => {
    const h = await fixture(); expect((await h.run('move', { ...h.moveBody(), grid_token: mintR1MeetGridToken(h.w.now() - age, h.w.source)! })).status).toBe(200);
  });
  it('a raw no-monthly-headroom snapshot refuses even though the booking already owns a hold', async () => {
    const h = await fixture(true); h.w.db.settings.admits = false;
    expect(await h.run('move')).toEqual(r1PublicError('slot_unavailable')); noRelease(h);
  });
  it('old slot beyond the configured horizon has no interval/day to subtract', async () => {
    const h = await fixture(true); h.b.row.start_at = '2030-01-10T06:00:00.000Z'; h.b.row.end_at = '2030-01-10T06:45:00.000Z';
    expect((await h.run('move')).status).toBe(200);
  });
});

describe('move CAS and recovery preserve the persisted booking', () => {
  it.each(['source', 'status', 'version', 'start', 'end', 'bot'])('fresh runtime %s mismatch refuses before Recall', async (field) => {
    const h = await fixture(true);
    h.w.scriptRpc(READ, async (_a, next) => {
      const result = await next();
      if (field === 'source') Object.assign(h.b.row, { source: 'ashby', ashby_interview_event_id: fixtureId(), ashby_schedule_id: fixtureId(), ashby_scheduled_by_user_id: fixtureId() });
      if (field === 'status') h.b.row.status = 'bot_joining';
      if (field === 'version') h.b.row.version++;
      if (field === 'start') h.b.row.start_at = '2030-01-01T05:30:00.000Z';
      if (field === 'end') h.b.row.end_at = '2030-01-01T07:00:00.000Z';
      if (field === 'bot') h.b.row.recall_bot_id = null;
      return result;
    });
    // For slot changes keep the snapshot of the authenticated old interval so this tests the runtime comparison.
    const snapshot = await h.w.store.capacity({ from: '2029-12-31T18:30:00Z', to: '2030-01-07T18:30:00Z', nowIso: new Date(h.w.now()).toISOString() });
    h.w.scriptRpc('r1_meet_public_capacity', ok(snapshot));
    const result = await h.run('move'); expect(result).toEqual(r1PublicError('move_not_allowed')); noRelease(h);
  });
  it.each(['version', 'key_attempt'])('%s contention at replace is one refusal and one recovery, no second move', async (field) => {
    const h = await fixture(true); h.b.row.key_attempt = 4;
    h.w.scriptRpc(REPLACE, async (args, next) => {
      expect(args.p_expected_key_attempt).toBe(4); h.b.row[field]++; return next();
    });
    expect(await h.run('move')).toEqual(r1PublicError('move_not_allowed'));
    expect(h.calls(MOVE)).toEqual([]); h.recovery(); expect(h.b.row.start_at).toBe(h.b.input.startAt);
    expect(h.calls(REPLACE)).toHaveLength(2); // the one scripted CAS (plus its fake-model record), never a second CAS
  });
  it.each(R1_PUBLIC_MOVE_CODES)('SQL %s after replace queues recovery for the persisted booking', async (code) => {
    const h = await fixture(true); h.w.scriptRpc(MOVE, ok({ status: 'refused', code }));
    const result = await h.run('move'); expect(result).toEqual(r1PublicError(r1PublicRefusalCode('move', code)));
    h.recovery(); expect(h.b.row.start_at).toBe(h.b.input.startAt); expect(h.b.row.recall_bot_id).toBeNull();
    if (code === 'not_found') expect(h.w.monotonicNow()).toBe(2000); safe(h, result);
  });
  it.each(['lost replace before', 'lost replace after', 'lost move before', 'lost move after', 'malformed replace', 'malformed move'])('%s always recovers without another move', async (state) => {
    const h = await fixture(true); const rpc = state.includes('replace') ? REPLACE : MOVE;
    h.w.scriptRpc(rpc, async (_a, next) => {
      if (state.endsWith('after') || state.startsWith('malformed')) await next();
      if (state.startsWith('malformed')) return ok({ status: 'unexpected', email: h.w.typed.email });
      throw new Error(h.w.typed.email);
    });
    const version = h.b.row.version;
    const result = await h.run('move'); expect(result).toEqual(r1PublicError('temporarily_unavailable')); h.recovery();
    expect(h.calls(MOVE).length).toBeLessThanOrEqual(2); // scripted transport plus fake model recording
    expect(h.b.row.start_at).toBe(state === 'lost move after' || state === 'malformed move' ? '2030-01-01T06:30:00.000Z' : h.b.input.startAt);
    if (state.includes('replace')) {
      // Recovery re-read the row: only an unlanded replace is sent again, so ONE generation either way.
      replacedOnce(h, version); await converge(h);
    }
    safe(h, result);
  });
  it.each(['deadline after release', 'flag after release', 'deadline after replace', 'flag after replace'])('%s stops new work but still recovers', async (state) => {
    const h = await fixture(true), version = h.b.row.version;
    const change = () => state.startsWith('deadline') ? h.w.advance(20000) : h.off();
    if (state.endsWith('release')) h.w.scriptRecall('DELETE', async (_req, next) => { const result = await next(); change(); return result; });
    else h.w.scriptRpc(REPLACE, async (_args, next) => { const result = await next(); change(); return result; });
    expect(await h.run('move')).toEqual(r1PublicError('temporarily_unavailable')); expect(h.calls(MOVE)).toEqual([]);
    // A removed bot is never left on the row: the replace is sent in recovery when admission closed first.
    expect(h.w.recallFake.bots.has(h.b.botId!)).toBe(false); replacedOnce(h, version); await converge(h);
  });
  it.each(['deadline', 'flag'])('%s closing during Recall GET forbids DELETE', async (state) => {
    const h = await fixture(true); h.w.scriptRecall('GET', async (_req, next) => {
      const result = await next(); if (state === 'deadline') h.w.advance(20000); else h.off(); return result;
    });
    expect(await h.run('move')).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.w.recallFake.calls.map((c) => c.method)).toEqual(['GET']); expect(h.calls(REPLACE)).toEqual([]); expect(h.calls(MOVE)).toEqual([]);
    expect(h.w.queue).toEqual([]); expect(h.w.recallFake.bots.has(h.b.botId!)).toBe(true);
  });
  it('lost DELETE reply that landed: one confirming GET proves removal, so replace in recovery, never a move', async () => {
    const h = await fixture(true), version = h.b.row.version;
    h.w.scriptRecall('DELETE', async (_req, next) => { await next(); throw new Error(h.w.typed.email); });
    const result = await h.run('move'); expect(result).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.w.recallFake.calls.map((c) => c.method)).toEqual(['GET', 'DELETE', 'GET']);
    expect(h.calls(REPLACE)).toHaveLength(1); expect(h.calls(MOVE)).toEqual([]);
    expect(h.w.recallFake.bots.has(h.b.botId!)).toBe(false); replacedOnce(h, version); await converge(h); safe(h, result);
  });
  it('lost DELETE reply that did not land: the confirming GET finds the bot, so the booking is untouched', async () => {
    const h = await fixture(true), before = structuredClone(h.b.row);
    h.w.scriptRecall('DELETE', new Error(h.w.typed.email));
    const result = await h.run('move'); expect(result).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.w.recallFake.calls.map((c) => c.method)).toEqual(['GET', 'GET']); // the scripted DELETE never reached the fake
    expect(h.calls(REPLACE)).toEqual([]); expect(h.calls(MOVE)).toEqual([]); expect(h.w.queue).toEqual([]);
    expect(h.b.row).toEqual(before); expect(h.w.recallFake.bots.has(h.b.botId!)).toBe(true); safe(h, result);
  });
  it('lost DELETE reply and an unreadable confirming GET: no replace, no job, one closed uncertainty alert', async () => {
    const h = await fixture(true), before = structuredClone(h.b.row);
    h.w.scriptRecall('DELETE', async (_req, next) => { await next(); throw new Error(h.w.typed.email); });
    h.w.scriptRecall('GET', (_req, next) => next(), new Error(h.w.onFile.email));
    const result = await h.run('move'); expect(result).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.calls(REPLACE)).toEqual([]); expect(h.calls(MOVE)).toEqual([]); expect(h.w.queue).toEqual([]); expect(h.b.row).toEqual(before);
    expect(h.w.logs).toEqual([{ level: 'error', meta: { error_category: 'r1_meet_public_setup_error', error_type: 'manage_release_uncertain' } }]);
    safe(h, result);
  });
  it.each([48, 49])('a held bot at generation %i keeps one replace and one reschedule of headroom', async (version) => {
    const h = await fixture(true); h.b.row.version = version;
    const result = await h.run('move');
    if (version === 49) { expect(result).toEqual(r1PublicError('move_not_allowed')); noRelease(h); }
    else { expect(result.status).toBe(200); expect(h.b.row.version).toBe(50); }
  });
  it('recovery DB failure after a removed bot answers closed503 with one setup_error line', async () => {
    const h = await fixture(true);
    h.w.scriptRpc(REPLACE, new Error(h.w.typed.email), new Error(h.w.typed.phone));
    const result = await h.run('move'); expect(result).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.w.queue).toEqual([]); expect(h.calls(MOVE)).toEqual([]);
    expect(h.w.logs).toEqual([{ level: 'error', meta: { error_category: 'r1_meet_public_setup_error', error_type: 'manage_recovery_failed' } }]);
    safe(h, result);
  });
  it.each(['not_allowed', 'in_past', 'round_not_live', 'version_exhausted', 'not_found', 'invalid_action', 'invalid_request', 'duplicate', 'bot_conflict', 'bot_in_use', 'key_attempts_exhausted'])('replace %s is bounded to one refusal with recovery', async (status) => {
    const h = await fixture(true);
    const data = status === 'not_found' || status === 'invalid_action' ? { status }
      : status === 'invalid_request' ? { status, field: 'now' }
      : { status, booking_id: h.b.row.id, version: h.b.row.version, key_attempt: h.b.row.key_attempt, booking_status: h.b.row.status };
    h.w.scriptRpc(REPLACE, ok(data));
    // version_exhausted cannot answer a generation the headroom guard admitted: drift, not a refusal.
    expect(await h.run('move')).toEqual(r1PublicError(['not_allowed', 'not_found'].includes(status) ? 'move_not_allowed' : 'temporarily_unavailable'));
    // An answered replace is never sent again; ensure_bot converges from whatever the row now says.
    expect(h.calls(REPLACE)).toHaveLength(1); expect(h.calls(MOVE)).toEqual([]); h.recovery();
  });
  it.each(['deadline', 'flag'])('%s closing after SQL move commits preserves the winning slot and recovers by ID', async (state) => {
    const h = await fixture(true); h.w.scriptRpc(MOVE, async (_args, next) => {
      const result = await next(); if (state === 'deadline') h.w.advance(20000); else h.off(); return result;
    });
    expect(await h.run('move')).toEqual(r1PublicError('temporarily_unavailable')); h.recovery();
    expect(h.b.row.start_at).toBe('2030-01-01T06:30:00.000Z'); expect(h.b.row.status).toBe('pending');
    expect(h.b.row.move_count).toBe(1); expect(h.b.row.meet_url).toBe(h.b.input.meetUrl);
    expect(h.w.db.jobs().filter((j) => j.payload.kind === 'calendar_sync' && j.payload.op === 'move')).toHaveLength(1);
  });
  it('recovery enqueue failure overrides a refusal with closed503 and setup_error', async () => {
    const h = await fixture(true); h.w.scriptRpc(MOVE, ok({ status: 'refused', code: 'slot_full' }));
    h.w.scriptQueue(new Error(h.w.typed.email));
    const result = await h.run('move'); expect(result).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.w.logs).toEqual([{ level: 'error', meta: { error_category: 'r1_meet_public_setup_error', error_type: 'manage_recovery_enqueue' } }]); safe(h, result);
  });
  it('no-bot attach contention is refused by SQL, with no runtime read/release', async () => {
    const h = await fixture(); h.w.scriptRpc(MOVE, async (_a, next) => {
      setStatus(h, 'bot_scheduled'); return next();
    });
    expect(await h.run('move')).toEqual(r1PublicError('move_not_allowed')); expect(h.w.recallFake.calls).toEqual([]); expect(h.w.queue).toEqual([]);
  });
});

describe('cancel and withdrawal are one atomic RPC, including replay', () => {
  it.each([false, true])('withdraw_consent=%s cancels/refunds and delegates all jobs to SQL', async (withdraw) => {
    const h = await fixture(true); const result = await h.run('cancel', { token: h.b.token, withdraw_consent: withdraw });
    expect(result).toEqual({ status: 200, headers: { 'Cache-Control': 'no-store' }, body: { status: 'cancelled' } });
    expect(h.calls(READ)).toEqual([]); expect(h.calls(CANCEL)).toHaveLength(1);
    expect(h.b.row).toMatchObject({ status: 'cancelled', reason: 'candidate_cancelled' });
    expect(h.w.db.tables.interview_rounds[0]).toMatchObject({ status: 'cancelled', hold_refunded: true });
    const grant = h.w.db.tables.interview_round_consents[0]!; expect(grant.withdrawn_at !== null).toBe(withdraw);
    const jobs = h.w.db.tables.job_queue;
    expect(jobs.some((j) => j.payload.kind === 'bot_release')).toBe(true);
    expect(jobs.some((j) => j.payload.kind === 'calendar_sync' && j.payload.op === 'cancel')).toBe(true);
    expect(jobs.some((j) => j.payload.kind === 'ashby_booked_tag' && j.payload.op === 'remove')).toBe(true);
    expect(jobs.some((j) => j.name === 'r1.recording.erase')).toBe(withdraw);
    const count = jobs.length; expect(await h.run('cancel', { token: h.b.token, withdraw_consent: withdraw })).toEqual(result);
    expect(h.w.db.tables.job_queue).toHaveLength(count); expect(await h.run('read')).toEqual(r1PublicError('not_found'));
    expect(h.w.recallFake.calls).toEqual([]); safe(h, result);
  });
  it.each(['after-end', 'cutoff', 'dispatched'])('%s is refused without a manage-read', async (state) => {
    const h = await fixture();
    if (state === 'after-end') h.w.advance(Date.parse(h.b.row.end_at) - h.w.now());
    if (state === 'cutoff') h.w.advance(Date.parse(h.b.row.start_at) - 1800000 - h.w.now());
    if (state === 'dispatched') setStatus(h, 'bot_joining');
    const result = await h.run('cancel'); expect(result).toEqual(r1PublicError(state === 'after-end' ? 'not_found' : 'cancel_not_allowed'));
    expect(h.calls(READ)).toEqual([]); expect(h.b.row.status).not.toBe('cancelled');
  });
  it.each(R1_PUBLIC_CANCEL_CODES)('maps cancel %s', async (code) => {
    const h = await fixture(); h.w.scriptRpc(CANCEL, ok({ status: 'refused', code }));
    expect(await h.run('cancel')).toEqual(r1PublicError(r1PublicRefusalCode('cancel', code)));
  });
  it('SQL pins atomic refund/withdrawal and terminal/bot outbox ownership', () => {
    const sql = readFileSync(new URL('../../../supabase/migrations/0143_r1_meet_public_bookings.sql', import.meta.url), 'utf8');
    const cancel = sql.slice(sql.indexOf('create or replace function screening_v2.r1_meet_public_cancel_booking'), sql.indexOf('create or replace function screening_v2.r1_meet_public_reconsent'));
    for (const word of ['candidate_cancelled', 'already_cancelled', 'r1_transition_round', 'r1_withdraw_consent', 'bot_release', 'booking_dispatched']) expect(cancel).toContain(word);
    for (const word of ['calendar_sync', 'ashby_booked_tag', 'enqueue_r1_meet_public_terminal']) expect(sql).toContain(word);
  });
});

describe('current candidate_web consent, never HR attestation', () => {
  it('uses current required set/minimized proof and keeps the manage token valid', async () => {
    const h = await fixture(); const digest = h.b.row.manage_token_digest;
    const result = await reconsentR1PublicBooking(h.deps, { body: { token: h.b.token, consent: h.consent() },
      startedAt: h.w.monotonicNow(), ip: '192.0.2.87', userAgent: 'x'.repeat(300) });
    expect(result.body).toEqual({ status: 'consented' }); expect(h.b.row.manage_token_digest).toBe(digest);
    expect(h.w.db.tables.interview_round_consents.at(-1)).toMatchObject({ method: 'candidate_web', attested_by_external_id: null,
      attested_at: null, india_location_attested: null, proof: { ip_prefix: '192.0.2.0/24', user_agent: 'x'.repeat(256), india_location_confirmed: true } });
    expect((await h.run('read')).body.consent_current).toBe(true); expect(h.w.queue).toEqual([]); safe(h, result);
  });
  it.each(['stale', 'incomplete', 'India false', 'missing notice', 'wrong locale', 'dispatched'])('%s refusal', async (state) => {
    const h = await fixture(), consent = h.consent();
    if (state === 'stale') consent.template_version = 'older';
    if (state === 'incomplete') consent.consents = ['another_consent'];
    if (state === 'India false') consent.in_india = false;
    if (state === 'missing notice') h.w.db.tables.interview_round_consent_templates.length = 0;
    if (state === 'wrong locale') h.w.template.locale = 'hi-IN';
    if (state === 'dispatched') setStatus(h, 'in_call');
    const result = await h.run('consent', { token: h.b.token, consent });
    expect(result).toEqual(r1PublicError(state === 'stale' ? 'consent_stale' : ['incomplete', 'India false'].includes(state) ? 'invalid_request'
      : state === 'dispatched' ? 'cancel_not_allowed' : 'temporarily_unavailable', h.w.template.version));
    if (state !== 'dispatched') expect(h.calls(CONSENT)).toEqual([]); expect(h.w.db.tables.interview_round_consents).toHaveLength(1);
  });
  it('SQL consent_stale reloads newest notice after a concurrent template change', async () => {
    const h = await fixture(); h.w.scriptRpc(CONSENT, async () => {
      h.w.template.version = '2030-02'; return ok({ status: 'refused', code: 'consent_stale' });
    });
    expect(await h.run('consent')).toEqual(r1PublicError('consent_stale', '2030-02'));
  });
  it('stale RPC with no current usable notice becomes unavailable', async () => {
    const h = await fixture(); h.w.scriptRpc(CONSENT, async () => {
      h.w.db.tables.interview_round_consent_templates.length = 0; return ok({ status: 'refused', code: 'consent_stale' });
    });
    expect(await h.run('consent')).toEqual(r1PublicError('temporarily_unavailable'));
  });
  it.each(['read', 'move', 'cancel', 'consent'] as const)('%s drops driver drift and malicious vendor text', async (action) => {
    const h = await fixture(); h.w.scriptRpc(({ read: READ, move: MOVE, cancel: CANCEL, consent: CONSENT })[action],
      new Error(`${h.b.token} ${h.w.typed.name} ${h.w.typed.email} ${h.w.typed.phone} ${h.w.onFile.email}`));
    const result = await h.run(action); expect(result).toEqual(r1PublicError('temporarily_unavailable')); safe(h, result);
  });
  it.each(R1_PUBLIC_RECONSENT_CODES)('maps reconsent %s', async (code) => {
    const h = await fixture(); h.w.scriptRpc(CONSENT, ok({ status: 'refused', code }));
    expect(await h.run('consent')).toEqual(r1PublicError(r1PublicRefusalCode('reconsent', code), h.w.template.version));
  });
  it.each([READ, MOVE, CANCEL, CONSENT])('%s invalid RPC answer is closed503', async (rpc) => {
    const h = await fixture(); const field = rpc === READ ? 'digest' : rpc === MOVE ? 'version' : rpc === CANCEL ? 'withdraw_consent' : 'consent';
    h.w.scriptRpc(rpc, ok({ status: 'invalid_request', field }));
    const result = await h.run(rpc === READ ? 'read' : rpc === MOVE ? 'move' : rpc === CANCEL ? 'cancel' : 'consent');
    expect(result).toEqual(r1PublicError('temporarily_unavailable')); expect(h.w.logs.some((l) => l.meta.error_category === 'r1_meet_public_setup_error')).toBe(true); safe(h, result);
  });
});

describe('book -> S05 invite -> manage move -> S05 update', () => {
  it('only on-file attendee; invite retry sends once; old token dies on move send, new token works', async () => {
    const w = createR1MeetPublicBookingWorld(), guard = w.installNetworkTripwire();
    cleanups.push(() => { guard.restore(); expect(guard.hits()).toBe(0); });
    const bookingId = fixtureId();
    expect((await bookR1PublicInterview({ db: w.client as any, ashby: w.ashby, config: w.publicConfig, active: () => true,
      now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep, source: w.source, log: w.log,
      google: w.google, randomUuid: () => bookingId }, { body: w.bookBody(), startedAt: 0, ip: '192.0.2.87', userAgent: null })).status).toBe(201);
    const flow = flowOf(w);
    const meta = r1MeetJobMeta({ attempts: 1, maxAttempts: 10, createdAt: new Date(w.now()).toISOString() });
    const sends = () => w.googleFake.calls.filter((c) => c.method !== 'GET' && c.query.sendUpdates === 'all');
    await runR1MeetCalendarSync(flow, { kind: 'calendar_sync', op: 'invite', bookingId }, meta);
    expect(sends()).toHaveLength(1); expect(sends()[0]!.body).toMatchObject({ attendees: [{ email: w.onFile.email }] });
    const tokenFrom = (body: unknown) => /#m=([A-Za-z0-9_-]{43})/.exec((body as { description: string }).description)![1]!;
    const old = tokenFrom(sends()[0]!.body);
    await runR1MeetCalendarSync(flow, { kind: 'calendar_sync', op: 'invite', bookingId }, meta); expect(sends()).toHaveLength(1);
    const deps: R1PublicManageDeps = { db: w.client as any, config: w.publicConfig, source: w.source, active: () => true,
      now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep, log: w.log, recall: w.recall, enqueue: w.enqueue };
    const read = (token: string) => readR1PublicManage(deps, { body: { token }, startedAt: w.monotonicNow() });
    expect((await read(old)).status).toBe(200);
    expect((await moveR1PublicBooking(deps, { startedAt: w.monotonicNow(), body: { token: old, slot_start: '2030-01-01T07:00:00.000Z', grid_token: mintR1MeetGridToken(w.now() - 3500, w.source)! } })).status).toBe(200);
    expect(sends()).toHaveLength(1); // No synchronous Calendar call from manage.
    await runR1MeetCalendarSync(flow, { kind: 'calendar_sync', op: 'move', bookingId }, meta);
    expect(sends()).toHaveLength(2); expect(sends()[1]!.body).not.toHaveProperty('attendees');
    const fresh = tokenFrom(sends()[1]!.body); expect(fresh).not.toBe(old);
    expect(w.db.booking(bookingId)!.manage_token_digest).toBe(r1MeetManageTokenDigest(fresh, w.source));
    expect(await read(old)).toEqual(r1PublicError('not_found')); expect((await read(fresh)).status).toBe(200);
    await runR1MeetCalendarSync(flow, { kind: 'calendar_sync', op: 'move', bookingId }, meta); expect(sends()).toHaveLength(2);
    const attendeeWrites = w.googleFake.calls.filter((c) => c.body && Object.hasOwn(c.body as object, 'attendees'));
    expect(attendeeWrites).toHaveLength(1); expect(attendeeWrites[0]!.body).toMatchObject({ attendees: [{ email: w.onFile.email }] });
    for (const marker of [w.typed.name, w.typed.email, w.typed.phone, old, fresh]) expect(inspect([w.logs, w.queue, w.audits], { depth: null })).not.toContain(marker);
  });
});
