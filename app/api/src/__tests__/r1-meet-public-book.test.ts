/** Booking's first-answer order, atomic commit ownership and privacy, with no live transports. */
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { bookR1PublicInterview, type R1PublicBookDeps } from '../lib/r1/meet/public/book.js';
import { getR1PublicSlots } from '../lib/r1/meet/public/slots-service.js';
import { R1_PUBLIC_PRECHECK_CODES, R1_PUBLIC_CREATE_CODES, R1_PUBLIC_INVALID_FIELDS } from '../lib/r1/meet/public/store.js';
import { r1PublicError, r1PublicRefusalCode, r1PublicUncertain } from '../lib/r1/meet/public/http.js';
import { mintR1MeetGridToken, r1MeetThrottleDigest } from '../lib/r1/meet/public/tokens.js';
import { GOOGLE_CALENDAR_EVENTS_URL } from '../integrations/google/http.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';
import { fixtureId } from './support/r1-meet-harness.js';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach((f) => f()); });
const CREATE = 'r1_meet_create_round_from_public', PRECHECK = 'r1_meet_public_precheck', PERSON = 'r1_meet_public_person_check';
const EVENTS = new URL(GOOGLE_CALENDAR_EVENTS_URL).pathname;
const ok = (data: unknown) => ({ data, error: null });
function fixture() {
  const w = createR1MeetPublicBookingWorld(); const guard = w.installNetworkTripwire();
  cleanups.push(() => { guard.restore(); expect(guard.hits()).toBe(0); });
  let active = true;
  const bookingId = fixtureId(); const body = w.bookBody(); const startedAt = w.monotonicNow();
  let deps: R1PublicBookDeps = { db: w.client as any, ashby: w.ashby, config: w.publicConfig, source: w.source,
    active: () => active, now: w.now, monotonicNow: w.monotonicNow, sleep: w.sleep, log: w.log,
    google: w.google, randomUuid: () => bookingId };
  const run = (value: unknown = body) => bookR1PublicInterview(deps, { body: value, startedAt, ip: '192.0.2.87', userAgent: 'world-browser' });
  const local = () => { w.db.tables.candidates[0]!.phone_e164 = w.typed.phone; };
  const calls = (name: string) => w.db.calls.filter((c) => c.name === name);
  const deletes = () => w.googleFake.calls.filter((c) => c.method === 'DELETE');
  const noIdentity = () => { expect(calls('r1_meet_public_local_rows')).toEqual([]); expect(w.ashbyCalls).toEqual([]);
    expect(w.db.calls.filter((c) => c.kind === 'from' && ['candidates', 'ashby_application_links'].includes(c.name))).toEqual([]); };
  const noBooking = () => { expect(w.db.tables.r1_meet_bookings).toEqual([]); expect(w.db.tables.interview_rounds).toEqual([]);
    expect(w.db.tables.interview_round_consents).toEqual([]); expect(w.db.tables.job_queue).toEqual([]); };
  return { w, get deps() { return deps; }, set deps(value: R1PublicBookDeps) { deps = value; }, body, bookingId, run, local, calls, deletes, noIdentity, noBooking, off: () => { active = false; } };
}
type Harness = ReturnType<typeof fixture>;
function expected(h: Harness) { return { status: 201, headers: { 'Cache-Control': 'no-store' },
  body: { status: 'booked', start_at: h.body.slot_start, end_at: '2030-01-01T06:45:00.000Z' } }; }
function assertPersonPrecheck(h: Harness) {
  const names = h.w.db.calls.map((c) => c.name); const at = names.indexOf(PERSON);
  expect(names[at + 1]).toBe(PRECHECK);
  // 0151: the person check carries the pool of Ashby records and the same clock as the precheck.
  expect(h.calls(PERSON)[0]?.args).toEqual(h.calls(PRECHECK)[0]?.args && {
    p_candidate_id: h.calls(PRECHECK)[0]!.args!.p_candidate_id,
    p_ashby_application_id: h.calls(PRECHECK)[0]!.args!.p_ashby_application_id,
    p_ashby_candidate_ids: [h.w.personId], p_now: h.calls(PRECHECK)[0]!.args!.p_now });
  if (h.calls(CREATE).length) expect(h.calls(CREATE)[0]!.args).toMatchObject({
    p_candidate_id: h.calls(PERSON)[0]!.args!.p_candidate_id, p_ashby_application_id: h.calls(PERSON)[0]!.args!.p_ashby_application_id });
}
function assertSafe(h: Harness, answer: unknown) {
  const persistentCalls = h.w.db.calls.filter((c) => c.name !== 'r1_meet_public_local_rows');
  const nonlookupAshby = h.w.ashbyCalls.filter((c) => c.operation !== 'candidate.search');
  const text = inspect([answer, h.w.logs, h.w.audits, h.w.queue, persistentCalls, nonlookupAshby, h.w.googleFake.calls,
    h.w.db.tables.r1_meet_bookings, h.w.db.tables.interview_round_consents, h.w.db.tables.job_queue], { depth: null });
  for (const marker of Object.values(h.w.typed)) expect(text).not.toContain(marker);
  expect(inspect(answer)).not.toContain(h.w.onFile.email);
  for (const call of h.w.googleFake.calls.filter((c) => c.method === 'POST' && c.path === EVENTS)) {
    expect(call.body).not.toHaveProperty('attendees'); expect(call.query.sendUpdates).toBe('none');
  }
}

describe('first-answer order and atomic success', () => {
  it.each(['linked search', 'local', 'import'] as const)('%s commits one round, consent, booking and three jobs', async (mode) => {
    const h = fixture(); if (mode === 'local') h.local(); if (mode === 'import') h.w.db.tables.ashby_application_links.length = 0;
    const answer = await h.run(); expect(answer).toEqual(expected(h)); assertPersonPrecheck(h); assertSafe(h, answer);
    expect(h.w.db.tables.r1_meet_bookings).toHaveLength(1); expect(h.w.db.tables.interview_rounds).toHaveLength(1);
    expect(h.w.db.tables.interview_round_consents).toHaveLength(1); expect(h.w.db.tables.job_queue.map((j) => j.payload.kind)).toEqual(['ensure_bot', 'calendar_sync', 'ashby_booked_tag']);
    expect(h.w.db.tables.interview_round_consents[0]).toMatchObject({ method: 'candidate_web', attested_at: null, attested_by_external_id: null,
      india_location_attested: null, proof: { ip_prefix: '192.0.2.0/24', user_agent: 'world-browser', india_location_confirmed: true } });
    const names = h.w.timeline;
    expect(names.indexOf('db:public_throttle_hit')).toBeLessThan(names.indexOf('db:public_capacity'));
    expect(names.indexOf('db:public_capacity')).toBeLessThan(names.indexOf('db:public_local_rows'));
    expect(names.indexOf('db:public_precheck')).toBeLessThan(names.findIndex((s) => s.startsWith('google:')));
    expect(names.findIndex((s) => s.startsWith('google:GET:/v2/spaces/'))).toBeLessThan(names.indexOf('db:create_round_from_public'));
    expect(h.deletes()).toEqual([]); expect(h.w.recallFake.calls).toEqual([]);
  });
  it('inactive wins over invalid body, missing key and every port', async () => {
    const h = fixture(); h.off(); delete h.w.source['WORKER_CONTEXT_SECRET'];
    expect(await h.run(null)).toEqual(r1PublicError('booking_disabled'));
    expect(h.w.db.calls).toEqual([]); expect(h.w.googleFake.calls).toEqual([]); expect(h.w.ashbyCalls).toEqual([]);
  });
  it.each([null, [], {}, { extra: true }])('strict malformed body refuses without DB', async (value) => {
    const h = fixture(); expect(await h.run(value)).toEqual(r1PublicError('invalid_request')); expect(h.w.db.calls).toEqual([]);
  });
  it('missing HMAC configuration refuses before DB', async () => {
    const h = fixture(); delete h.w.source['WORKER_CONTEXT_SECRET'];
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); expect(h.w.db.calls).toEqual([]);
  });
  it.each(['bad MAC', 'future', 'old', 'young', 'honeypot'] as const)('%s before throttle/replay/identity', async (mode) => {
    const h = fixture();
    // A character well inside the MAC (the last one also carries padding bits, a non-canonical form).
    if (mode === 'bad MAC') { const at = h.body.grid_token.length - 10;
      h.body.grid_token = h.body.grid_token.slice(0, at) + (h.body.grid_token[at] === 'A' ? 'B' : 'A') + h.body.grid_token.slice(at + 1); }
    if (mode === 'future') h.body.grid_token = mintR1MeetGridToken(h.w.now() + 1, h.w.source)!;
    if (mode === 'old') h.body.grid_token = mintR1MeetGridToken(h.w.now() - 1800001, h.w.source)!;
    if (mode === 'young') h.body.grid_token = mintR1MeetGridToken(h.w.now() - 2999, h.w.source)!;
    if (mode === 'honeypot') h.body.website = h.w.typed.email;
    // S06-WEB-3: a well-formed token the server cannot verify reloads the grid like an expired one.
    const answer = await h.run(); expect(answer.body).toEqual({ error: ['bad MAC', 'future', 'old'].includes(mode) ? 'slot_unavailable' : 'not_found' });
    expect(h.w.db.calls).toEqual([]); h.noIdentity(); h.noBooking();
    if (['young', 'honeypot'].includes(mode)) expect(h.w.monotonicNow()).toBe(2000);
  });
  it.each(['over', 'throw', 'invalid', 'driver'])('lookup throttle %s prevents replay and identity', async (mode) => {
    // The IP bucket passes alone; the identity call [email, phone, global:lookup] then answers.
    const h = fixture(); h.w.scriptRpc('r1_meet_public_throttle_hit', ok({ status: 'ok', over: [] }), mode === 'throw' ? new Error(h.w.typed.email)
      : mode === 'driver' ? { data: null, error: { code: '08006', message: h.w.typed.name } }
      : ok(mode === 'over' ? { status: 'ok', over: [2] } : { status: 'invalid_request', field: 'keys' }));
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); expect(h.w.db.calls).toHaveLength(2); h.noIdentity(); h.noBooking();
    if (mode === 'over') expect(h.w.logs[0]?.meta).toEqual({ error_category: 'r1_meet_public_throttle_global', error_type: 'lookup' });
  });
  it.each(['over', 'throw', 'invalid', 'driver'])('ip bucket %s alone stops before any other bucket', async (mode) => {
    const h = fixture(); h.w.scriptRpc('r1_meet_public_throttle_hit', mode === 'throw' ? new Error(h.w.typed.email)
      : mode === 'driver' ? { data: null, error: { code: '08006', message: h.w.typed.name } }
      : ok(mode === 'over' ? { status: 'ok', over: [0] } : { status: 'invalid_request', field: 'keys' }));
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); h.noIdentity(); h.noBooking();
    expect(h.w.db.calls.map((c) => c.args?.p_keys)).toEqual([[r1MeetThrottleDigest('ip', '192.0.2.87', h.w.source)]]);
    expect(h.w.logs).toEqual([]);
  });
  it('S06-SEC-1: one IP over its limit can no longer spend global:lookup or write identity rows', async () => {
    const h = fixture();
    const digest = (bucket: 'ip' | 'email' | 'global', value: string) => r1MeetThrottleDigest(bucket, value, h.w.source)!;
    // Schema-valid junk from one IP: a fresh email and phone each time and an off-grid slot (cheap refusals).
    for (let i = 0; i < 30; i++) {
      const answer = await h.run({ ...h.body, request_id: fixtureId(), email: `junk-${i}@example.invalid`,
        phone: `+9198${String(10000000 + i)}`, slot_start: '2030-01-01T06:01:00.000Z' });
      expect(answer.body.error).toBe(i < 20 ? 'slot_unavailable' : 'temporarily_unavailable');
    }
    const rows = h.w.db.tables.r1_meet_public_throttle;
    const hits = (key: string) => rows.find((r) => r.key_digest === key)?.hits ?? 0;
    expect(hits(digest('ip', '192.0.2.87'))).toBe(30);
    expect(hits(digest('global', 'lookup'))).toBe(20);
    expect(rows.filter((r) => [...Array(30).keys()].some((i) => r.key_digest === digest('email', `junk-${i}@example.invalid`)))).toHaveLength(20);
    expect(hits(digest('email', 'junk-25@example.invalid'))).toBe(0);
    h.noIdentity(); h.noBooking();
  });
  describe('the log says once an hour that a shared limit is nearly used up, and once that it is full', () => {
    const NEAR = 'r1_meet_public_throttle_near', FULL = 'r1_meet_public_throttle_global';
    const lines = (h: Harness) => h.w.logs.filter((l) => [NEAR, FULL].includes(l.meta.error_category ?? ''));
    /** `used` requests of the current hour, on the limit itself and on the count that watches it. */
    const seed = (h: Harness, kind: 'lookup' | 'book', used: number) => {
      const hour = new Date(Math.floor(h.deps.now() / 3_600_000) * 3_600_000).toISOString();
      const keys = [kind, `${kind}_near`].map((value) => r1MeetThrottleDigest('global', value, h.w.source));
      const rows = h.w.db.tables.r1_meet_public_throttle;
      const old = rows.filter((r) => keys.includes(r.key_digest) && Date.parse(r.bucket_start) === Date.parse(hour));
      if (old.length > 0) { for (const row of old) row.hits = used; return; }
      for (const key of keys) h.w.db.seedThrottle({ key_digest: key, bucket_start: hour, hits: used });
    };
    /** A lookup that stops at the slot check, each from its own made-up person and address. */
    const lookup = (h: Harness, i: number) => bookR1PublicInterview(h.deps, { ip: `192.0.2.${i}`, userAgent: null, startedAt: h.w.monotonicNow(),
      body: { ...h.body, request_id: fixtureId(), email: `person-${i}@example.invalid`, phone: `+9198${String(20000000 + i)}`,
        slot_start: '2030-01-01T06:01:00.000Z' } });

    it('lookups: silent at 239, one warning from the 240th, one line from the 301st, then quiet', async () => {
      const h = fixture(); seed(h, 'lookup', 238);
      expect((await lookup(h, 1)).body.error).toBe('slot_unavailable'); expect(lines(h)).toEqual([]);
      for (let i = 2; i <= 62; i++) expect((await lookup(h, i)).body.error).toBe('slot_unavailable'); // 240th to 300th
      expect(lines(h)).toEqual([{ level: 'warn', meta: { error_category: NEAR, error_type: 'lookup' } }]);
      for (let i = 63; i <= 70; i++) expect(await lookup(h, i)).toEqual(r1PublicError('temporarily_unavailable'));
      expect(lines(h).slice(1)).toEqual([{ level: 'error', meta: { error_category: FULL, error_type: 'lookup' } }]);
      assertSafe(h, null);
    });
    it('the next hour starts again', async () => {
      const h = fixture(); seed(h, 'lookup', 250); await lookup(h, 1); await lookup(h, 2); expect(lines(h)).toHaveLength(1);
      const later = h.w.now() + 3_600_000; h.deps = { ...h.deps, now: () => later };
      h.body.grid_token = mintR1MeetGridToken(later - 10_000, h.w.source)!;
      await lookup(h, 3); expect(lines(h)).toHaveLength(1);
      seed(h, 'lookup', 250); await lookup(h, 4);
      expect(lines(h).map((l) => l.meta)).toEqual(Array(2).fill({ error_category: NEAR, error_type: 'lookup' }));
    });
    it('bookings: the 32nd still books and is reported as nearly used up', async () => {
      const h = fixture(); seed(h, 'book', 31);
      expect(await h.run()).toEqual(expected(h));
      expect(lines(h)).toEqual([{ level: 'warn', meta: { error_category: NEAR, error_type: 'book' } }]); assertSafe(h, null);
    });
    it('bookings: a full limit seen first is one line, not two', async () => {
      const h = fixture(); seed(h, 'book', 40);
      expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable'));
      expect(lines(h)).toEqual([{ level: 'error', meta: { error_category: FULL, error_type: 'book' } }]); h.noBooking();
    });
    it('a log that fails changes nothing for the visitor', async () => {
      const h = fixture(); seed(h, 'book', 31);
      h.deps = { ...h.deps, log: { ...h.w.log, warn: () => { throw new Error('log down'); } } };
      expect(await h.run()).toEqual(expected(h));
    });
  });
  it.each(['full', 'closed', 'off-grid', 'notice', 'day cap', 'admission'])('%s slot refuses before any identity read', async (mode) => {
    const h = fixture();
    if (mode === 'full') Object.assign(h.deps.config.slot, { browserHeadroom: 2 });
    if (mode === 'closed') (h.deps.config.slot.closedDates as string[]).push('2030-01-01');
    if (mode === 'off-grid') h.body.slot_start = '2030-01-01T06:01:00.000Z';
    if (mode === 'notice') h.body.slot_start = '2030-01-01T03:30:00.000Z';
    if (mode === 'day cap') h.w.scriptRpc('r1_meet_public_capacity', ok({ status: 'ok', enabled: true, paused: false, admits: true,
      effective_concurrency: 2, intervals: [], day_counts: [{ ist_date: '2030-01-01', total: 20, public: 20 }] }));
    if (mode === 'admission') h.w.db.settings.admits = false;
    expect((await h.run()).body.error).toBe('slot_unavailable');
    h.noIdentity(); h.noBooking(); expect(h.w.googleFake.calls).toEqual([]);
  });
  it('full overlapping capacity is slot_unavailable without local or Ashby reads', async () => {
    const h = fixture(); h.w.scriptRpc('r1_meet_public_capacity', ok({ status: 'ok', enabled: true, paused: false, admits: true,
      effective_concurrency: 2, intervals: Array.from({ length: 2 }, () => ({ start_at: h.body.slot_start, end_at: '2030-01-01T06:45:00Z' })), day_counts: [] }));
    expect(await h.run()).toEqual(r1PublicError('slot_unavailable')); h.noIdentity();
  });
  it.each(['disabled', 'paused', 'throws', 'malformed'])('capacity %s fails unavailable before identity', async (mode) => {
    const h = fixture(); if (mode === 'disabled') h.w.db.settings.enabled = false; if (mode === 'paused') h.w.db.settings.paused = true;
    if (mode === 'throws') h.w.scriptRpc('r1_meet_public_capacity', new Error(h.w.typed.email));
    if (mode === 'malformed') h.w.scriptRpc('r1_meet_public_capacity', ok({ status: 'ok' }));
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); h.noIdentity(); h.noBooking();
  });
  it.each(['missing', 'stale', 'required', 'India'])('consent %s wins before identity', async (mode) => {
    const h = fixture(); if (mode === 'missing') h.w.db.tables.interview_round_consent_templates.length = 0;
    if (mode === 'stale') h.body.consent.template_version = 'old'; if (mode === 'required') h.body.consent.consents = ['another_key'];
    if (mode === 'India') h.body.consent.in_india = false;
    expect(await h.run()).toEqual(r1PublicError(mode === 'missing' ? 'temporarily_unavailable' : mode === 'stale' ? 'consent_stale' : 'invalid_request', h.w.template.version));
    h.noIdentity(); h.noBooking();
  });
  it('replays original 201 ahead of full slot, changed notice and identity', async () => {
    const h = fixture(); expect(await h.run()).toEqual(expected(h));
    const before = h.w.ashbyCalls.length, google = h.w.googleFake.calls.length;
    h.w.db.settings.admits = false; h.w.template.version = 'new';
    h.body.name = 'Different visitor'; h.body.email = 'different@example.invalid'; h.body.phone = '+919888888888';
    h.body.consent.in_india = false; h.body.slot_start = '2030-01-01T07:00:00Z';
    const answer = await h.run(); expect(answer).toEqual({ ...expected(h), body: { status: 'booked', start_at: '2030-01-01T06:00:00.000Z', end_at: '2030-01-01T06:45:00.000Z' } });
    expect(h.w.ashbyCalls).toHaveLength(before); expect(h.w.googleFake.calls).toHaveLength(google);
    expect(h.w.db.tables.interview_rounds).toHaveLength(1); expect(h.w.db.tables.job_queue).toHaveLength(3);
  });
  it('new request while live gives already_booked without time and with floor', async () => {
    const h = fixture(); await h.run(); h.body.request_id = fixtureId();
    const answer = await h.run(); expect(answer).toEqual(r1PublicError('already_booked')); expect(h.w.monotonicNow()).toBeGreaterThanOrEqual(2000);
    expect(h.w.db.tables.r1_meet_bookings).toHaveLength(1);
  });
});

describe('person, precheck, booking throttle and race refusal mapping', () => {
  it('an import exists race checks the adopted candidate immediately before precheck', async () => {
    const h = fixture(); const link = h.w.db.tables.ashby_application_links[0]!;
    h.w.db.tables.ashby_application_links.length = 0;
    h.w.scriptRpc('r1_meet_public_import_person_application', async (_a, next) => { h.w.db.tables.ashby_application_links.push(link); return next(); });
    expect(await h.run()).toEqual(expected(h)); assertPersonPrecheck(h);
  });
  it.each(['hold', 'block'])('a %s on another local candidate of the person refuses before Google', async (mode) => {
    const h = fixture(); const other = fixtureId();
    h.w.db.seedCandidate({ id: other, decision_use_blocked_at: mode === 'block' ? new Date(h.w.now()).toISOString() : null });
    Object.assign(h.w.db.linkApplication(fixtureId(), other), { external_candidate_id: h.w.personId });
    if (mode === 'hold') h.w.db.tables.data_subject_requests.push({ candidate_id: other, request_type: 'delete', request_status: 'fulfilled' });
    expect(await h.run()).toEqual(r1PublicError('not_found')); expect(h.w.googleFake.calls).toEqual([]);
  });
  it.each(['phone_engagement_active', 'phone_assessment_pending'] as const)('%s from persisted precheck state refuses', async (code) => {
    const h = fixture(); h.w.db.settings.phoneBlock = code;
    expect(await h.run()).toEqual(r1PublicError('not_found')); expect(h.w.googleFake.calls).toEqual([]);
  });
  it.each(['application_unknown', 'r1_completed', 'invalid_request', 'throw'])('person %s immediately before precheck', async (code) => {
    const h = fixture(); h.w.scriptRpc(PERSON, code === 'throw' ? new Error(h.w.typed.email)
      : ok(code === 'invalid_request' ? { status: code, field: 'candidate_id' } : { status: 'refused', code }));
    expect(await h.run()).toEqual(r1PublicError(['invalid_request', 'throw'].includes(code) ? 'temporarily_unavailable' : 'not_found'));
    expect(h.calls(PRECHECK)).toEqual([]); expect(h.w.googleFake.calls).toEqual([]); h.noBooking();
  });
  it.each(['browser', 'meet', 'phone'])('completed or counted R1 in %s channel refuses', async (channel) => {
    const h = fixture(); h.w.db.addRound({ candidate_id: h.w.candidateId, channel, status: 'cancelled', attempts_counted: 1 });
    expect(await h.run()).toEqual(r1PublicError('not_found')); expect(h.w.googleFake.calls).toEqual([]);
  });
  it('person-wide counted R1 under another candidate refuses', async () => {
    const h = fixture(); const other = fixtureId(); const link = h.w.db.linkApplication(fixtureId(), other);
    Object.assign(link, { external_candidate_id: h.w.personId });
    h.w.db.addRound({ candidate_id: other, status: 'completed', channel: 'browser' });
    expect(await h.run()).toEqual(r1PublicError('not_found')); expect(h.calls(PRECHECK)).toEqual([]);
  });
  it.each(R1_PUBLIC_PRECHECK_CODES)('precheck %s maps without Google', async (code) => {
    const h = fixture(); h.w.scriptRpc(PRECHECK, ok({ status: 'refused', code }));
    expect(await h.run()).toEqual(r1PublicError(r1PublicRefusalCode('book', code)));
    assertPersonPrecheck(h); expect(h.w.googleFake.calls).toEqual([]); h.noBooking();
    if (['already_booked', 'application_unknown', 'application_terminal', 'mapping_unavailable', 'dsar_hold', 'candidate_ineligible', 'r1_completed', 'phone_engagement_active', 'phone_assessment_pending'].includes(code)) expect(h.w.monotonicNow()).toBe(2000);
  });
  it.each(R1_PUBLIC_INVALID_FIELDS.precheck)('precheck invalid %s is setup unavailable', async (field) => {
    const h = fixture(); h.w.scriptRpc(PRECHECK, ok({ status: 'invalid_request', field }));
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); expect(h.w.googleFake.calls).toEqual([]);
  });
  it.each(['over', 'throws'])('global book cap %s before Google', async (mode) => {
    const h = fixture(); h.w.scriptRpc('r1_meet_public_throttle_hit', ok({ status: 'ok', over: [] }), ok({ status: 'ok', over: [] }),
      mode === 'throws' ? new Error(h.w.typed.phone) : ok({ status: 'ok', over: [0] }));
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); expect(h.w.googleFake.calls).toEqual([]);
    // The match's pool count line (0153, info) comes first; the cap is the one alert.
    if (mode === 'over') expect(h.w.logs.map((l) => l.meta).filter((m) => m.error_category !== 'r1_meet_public_pool'))
      .toEqual([{ error_category: 'r1_meet_public_throttle_global', error_type: 'book' }]);
  });
  it.each(R1_PUBLIC_CREATE_CODES)('create race %s compensates only this event and maps exactly', async (code) => {
    const h = fixture(); h.w.scriptRpc(CREATE, ok({ status: 'refused', code }));
    expect(await h.run()).toEqual(r1PublicError(r1PublicRefusalCode('book', code), h.w.template.version));
    expect(h.deletes()).toHaveLength(1); expect(h.deletes()[0]?.query.sendUpdates).toBe('none'); h.noBooking();
  });
  it.each(R1_PUBLIC_INVALID_FIELDS.create)('create invalid %s is definite refusal and cleanup', async (field) => {
    const h = fixture(); h.w.scriptRpc(CREATE, ok({ status: 'invalid_request', field }));
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); expect(h.deletes()).toHaveLength(1); h.noBooking();
  });
  it.each(['usable', 'missing'])('consent race reloads %s newest template', async (mode) => {
    const h = fixture(); h.w.scriptRpc(CREATE, async () => {
      h.w.template.version = '2030-02'; if (mode === 'missing') h.w.template.locale = 'hi-IN';
      return ok({ status: 'refused', code: 'consent_stale' });
    });
    expect(await h.run()).toEqual(r1PublicError(mode === 'usable' ? 'consent_stale' : 'temporarily_unavailable', '2030-02'));
    expect(h.deletes()).toHaveLength(1);
  });
});

describe('uncertain commit ownership, flags and deadline', () => {
  it('concurrent replay keeps winner, removes loser and returns original slot', async () => {
    const h = fixture(); const winner = fixtureId();
    h.w.scriptRpc(CREATE, async (args) => {
      h.w.db.seedPublicBooking({ id: winner, round_id: fixtureId(), candidate_id: h.w.candidateId, ashby_application_id: h.w.applicationId,
        public_request_id: args.p_public_request_id, start_at: '2030-01-01T07:00:00Z', end_at: '2030-01-01T07:45:00Z' });
      return ok({ status: 'replayed', booking_id: winner, start_at: '2030-01-01T07:00:00Z', end_at: '2030-01-01T07:45:00Z' });
    });
    expect((await h.run()).body).toEqual({ status: 'booked', start_at: '2030-01-01T07:00:00.000Z', end_at: '2030-01-01T07:45:00.000Z' });
    expect(h.deletes().map((c) => c.path)).toEqual([`${EVENTS}/${h.bookingId.replace(/-/g, '')}`]);
    expect(h.w.db.tables.r1_meet_bookings[0]?.id).toBe(winner);
  });
  it('same request with different candidate at SQL race is invalid and deletes loser', async () => {
    const h = fixture(); h.w.scriptRpc(CREATE, async (a, next) => {
      h.w.db.seedPublicBooking({ round_id: fixtureId(), public_request_id: a.p_public_request_id, candidate_id: fixtureId() }); return next();
    });
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); expect(h.deletes()).toHaveLength(1);
  });
  it.each(['lost', 'malformed after commit', 'throw after commit', 'off after commit', 'deadline after commit'])('%s reconciles persisted slot without deleting winner', async (mode) => {
    const h = fixture();
    if (mode === 'lost') h.w.db.failNext(CREATE, 'lost');
    else h.w.scriptRpc(CREATE, async (_a, next) => { const result = await next();
      if (mode === 'off after commit') h.off();
      if (mode === 'deadline after commit') h.w.advance(20001);
      if (mode === 'throw after commit') throw new Error(h.w.typed.email);
      return mode === 'malformed after commit' ? ok({ status: 'booked' }) : result;
    });
    expect(await h.run()).toEqual(expected(h)); expect(h.deletes()).toEqual([]); expect(h.w.db.tables.r1_meet_bookings).toHaveLength(1);
  });
  it.each(['driver before commit', 'throw', 'malformed', 'unique conflict', 'reconciliation failure'])('%s preserves a possibly committed event', async (mode) => {
    const h = fixture();
    if (mode === 'driver before commit' || mode === 'unique conflict') h.w.scriptRpc(CREATE, { data: null, error: { code: mode === 'unique conflict' ? '23505' : '08006', message: h.w.typed.email } });
    if (mode === 'throw') h.w.scriptRpc(CREATE, new Error(h.w.typed.name));
    if (mode === 'malformed') h.w.scriptRpc(CREATE, ok({ status: 'booked', unexpected: h.w.typed.phone }));
    if (mode === 'reconciliation failure') h.w.scriptRpc(CREATE, async () => { h.w.db.failNext('r1_meet_bookings', 'error'); throw new Error('lost'); });
    // S06-WEB-1: 504, which the page reads as uncertain and retries with the SAME request_id.
    const answer = await h.run(); expect(answer).toEqual(r1PublicUncertain()); expect(h.deletes()).toEqual([]);
    expect(answer).toMatchObject({ status: 504, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' }, body: { error: 'temporarily_unavailable' } });
    expect(h.w.logs.some((l) => l.meta.error_type === 'commit_uncertain')).toBe(true); assertSafe(h, answer);
  });
  it.each(['slot full', 'precheck already_booked', 'precheck capacity_exhausted'] as const)('S06-COR-1: a same-request_id resubmit racing its first attempt (%s) answers the 201 replay', async (mode) => {
    const h = fixture();
    // The first attempt commits while this one runs: after its early replay read, before its refusal.
    const commitFirst = () => h.w.db.seedPublicBooking({ id: fixtureId(), round_id: fixtureId(), candidate_id: h.w.candidateId,
      ashby_application_id: h.w.applicationId, public_request_id: h.body.request_id, start_at: h.body.slot_start, end_at: '2030-01-01T06:45:00Z' });
    if (mode === 'slot full') h.w.scriptRpc('r1_meet_public_capacity', async () => { commitFirst();
      return ok({ status: 'ok', enabled: true, paused: false, admits: true, effective_concurrency: 1,
        intervals: [{ start_at: h.body.slot_start, end_at: '2030-01-01T06:45:00Z' }], day_counts: [] }); });
    else h.w.scriptRpc(PRECHECK, async () => { commitFirst();
      return ok({ status: 'refused', code: mode === 'precheck already_booked' ? 'already_booked' : 'capacity_exhausted' }); });
    const answer = await h.run();
    expect(answer).toEqual(expected(h)); expect(h.w.sleeps).toEqual([]);
    expect(h.w.googleFake.calls).toEqual([]); expect(h.calls(CREATE)).toEqual([]);
    expect(h.w.db.tables.r1_meet_bookings).toHaveLength(1);
  });
  it('a refusal with no committed replay still answers the refusal (one extra replay read)', async () => {
    const h = fixture(); h.w.scriptRpc(PRECHECK, ok({ status: 'refused', code: 'already_booked' }));
    expect(await h.run()).toEqual(r1PublicError('already_booked')); expect(h.w.sleeps.length).toBe(1);
    const replays = h.w.db.calls.filter((c) => c.kind === 'from' && c.name === 'r1_meet_bookings');
    expect(replays).toHaveLength(2);
  });
  it('uncertain result plus a persisted other winner and absent own booking proves loser', async () => {
    const h = fixture(); h.w.scriptRpc(CREATE, async (a) => {
      h.w.db.seedPublicBooking({ round_id: fixtureId(), candidate_id: h.w.candidateId, public_request_id: a.p_public_request_id, start_at: h.body.slot_start, end_at: '2030-01-01T06:45:00Z' });
      throw new Error('lost');
    });
    expect(await h.run()).toEqual(expected(h)); expect(h.deletes()).toHaveLength(1);
  });
  it('inconsistent success is uncertain and never deletes a possible winner', async () => {
    const h = fixture(); h.w.scriptRpc(CREATE, async (_a, next) => { const result = await next();
      return ok({ ...(result.data as object), candidate_id: fixtureId() }); });
    expect(await h.run()).toEqual(expected(h)); expect(h.deletes()).toEqual([]);
  });
  it.each(['off', 'deadline'])('%s after preparation compensates and starts no commit', async (mode) => {
    const h = fixture(); const getSpace = h.w.google.meet.getSpace.bind(h.w.google.meet);
    const google = { calendar: h.w.google.calendar, meet: { ...h.w.google.meet, getSpace: async (id: string) => {
      const result = await getSpace(id); if (mode === 'off') h.off(); else h.w.advance(20001); return result;
    } } };
    Object.assign(h.deps, { google });
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); expect(h.calls(CREATE)).toEqual([]); expect(h.deletes()).toHaveLength(1);
  });
  it('late abort-ignoring precheck cannot start Google', async () => {
    const h = fixture(); h.w.scriptRpc(PRECHECK, async (_a, next) => { const reply = await next(); h.w.advance(20001); return reply; });
    expect(await h.run()).toEqual(r1PublicError('temporarily_unavailable')); expect(h.w.googleFake.calls).toEqual([]);
  });
  it('flags re-read immediately before external work', async () => {
    const h = fixture(); h.w.scriptRpc('r1_meet_public_throttle_hit', ok({ status: 'ok', over: [] }), ok({ status: 'ok', over: [] }), async () => { h.off(); return ok({ status: 'ok', over: [] }); });
    expect((await h.run()).status).toBe(503); expect(h.w.googleFake.calls).toEqual([]);
  });
  it('late fresh Ashby failure leaves shell, never Google/booking', async () => {
    const h = fixture(); h.w.db.tables.ashby_application_links.length = 0;
    const app = h.w.applications.get(h.w.applicationId); h.w.scriptAshby('application.info', app, app, new Error(h.w.typed.email));
    const answer = await h.run(); expect(answer).toEqual(r1PublicError('temporarily_unavailable'));
    expect(h.w.db.tables.candidates).toHaveLength(2); expect(h.w.googleFake.calls).toEqual([]); h.noBooking(); assertSafe(h, answer);
    expect(h.w.db.tables.candidates[1]!.email).toBe(h.w.onFile.email);
  });
});

describe('shared GET grid and public disclosure', () => {
  it.each(['open', 'no admits', 'disabled', 'paused', 'off', 'failure'])('GET slots %s uses the canonical capacity window', async (mode) => {
    const h = fixture(); if (mode === 'no admits') h.w.db.settings.admits = false;
    if (mode === 'disabled') h.w.db.settings.enabled = false; if (mode === 'paused') h.w.db.settings.paused = true; if (mode === 'off') h.off();
    if (mode === 'failure') h.w.scriptRpc('r1_meet_public_capacity', new Error(h.w.typed.email));
    const answer = await getR1PublicSlots({ store: h.w.store, config: h.w.publicConfig, now: h.w.now, check: () => {}, active: h.deps.active, source: h.w.source });
    expect(answer.status).toBe(['open', 'no admits'].includes(mode) ? 200 : 503);
    if (answer.status === 200) { expect(answer.body.fully_booked).toBe(mode === 'no admits');
      expect(Object.keys(answer.body)).toEqual(['timezone', 'slot_minutes', 'generated_at', 'grid_token', 'fully_booked', 'days']);
      const days = answer.body.days as { slots: Record<string, unknown>[] }[];
      for (const day of days) for (const slot of day.slots) expect(Object.keys(slot)).toEqual(['start_at', 'end_at', 'available']);
    }
    h.noIdentity(); if (mode === 'off') expect(h.w.db.calls).toEqual([]);
  });
  it('never uses typed name and minimizes request proof', async () => {
    const h = fixture(); const answer = await bookR1PublicInterview(h.deps, { body: h.body, startedAt: 0, ip: '192.0.2.87', userAgent: 'x'.repeat(300) });
    expect(answer.status).toBe(201); expect(h.calls(CREATE)[0]?.args?.p_consent).toMatchObject({ ip_prefix: '192.0.2.0/24', user_agent: 'x'.repeat(256) });
    assertSafe(h, answer);
  });
});
