/** Offline proof of the precommit boundary: no invite, DB commit, detached work or sensitive logs. */
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createR1MeetGoogle, resetR1MeetGoogleCache, setR1MeetGoogleTestSeams } from '../integrations/google/client.js';
import { GOOGLE_ERROR_CODES, GoogleError } from '../integrations/google/errors.js';
import { GOOGLE_SCOPES } from '../integrations/google/token.js';
import { GOOGLE_CALENDAR_EVENTS_URL, type GoogleTransportResponse } from '../integrations/google/http.js';
import type { GoogleCalendarEvent } from '../integrations/google/calendar.js';
import type { GoogleMeetSpace } from '../integrations/google/meet.js';
import { r1PublicError } from '../lib/r1/meet/public/http.js';
import { R1_MEET_PUBLIC_EVENT_SUMMARY } from '../lib/r1/meet/public/invite-copy.js';
import { prepareR1PublicGoogleBooking, compensateR1PublicGoogleBooking, R1_PUBLIC_GOOGLE_BOOKING_ALERTS as ALERTS,
  type R1PublicGoogleBookingDeps, type R1PublicPreparedGoogleBooking } from '../lib/r1/meet/public/google-booking.js';
import { createR1MeetPublicBookingWorld, type PublicWorldGoogleScript } from './support/r1-meet-public-booking-world.js';
import { FAKE_GOOGLE_CLIENT_ID, FAKE_GOOGLE_CLIENT_SECRET, FAKE_GOOGLE_REFRESH_TOKEN, fakeGoogleResponse } from './support/google-fake.js';

const BOOKING = ['abcd1234', '0000', '4000', '8000', 'b'.repeat(12)].join('-');
const EVENT = BOOKING.replace(/-/g, '');
const EVENTS_PATH = new URL(GOOGLE_CALENDAR_EVENTS_URL).pathname;
const EVENT_PATH = `${EVENTS_PATH}/${EVENT}`;
const SPACE_PATH = '/v2/spaces/fake-space-1';
const INPUT = Object.freeze({ startAt: '2030-01-01T06:00:00.000Z', endAt: '2030-01-01T06:45:00.000Z' });
const UNAVAILABLE = { status: 'unavailable' };
const cleanup: (() => void)[] = [];

function fixture(mode: 'calendar' | 'space' = 'calendar', production = false) {
  const w = createR1MeetPublicBookingWorld();
  const guard = w.installNetworkTripwire();
  cleanup.push(() => { expect(guard.hits()).toBe(0); guard.restore(); });
  const settings = { authMode: 'oauth_refresh' as const, dexEmail: 'lexy@world.example.invalid',
    clientId: FAKE_GOOGLE_CLIENT_ID, clientSecret: FAKE_GOOGLE_CLIENT_SECRET, refreshToken: FAKE_GOOGLE_REFRESH_TOKEN };
  w.googleFake.setGrantedScopes([GOOGLE_SCOPES.calendarEventsOwned, GOOGLE_SCOPES.meetSpaceSettings, GOOGLE_SCOPES.meetSpaceCreated]);
  const google = mode === 'calendar' ? w.google : createR1MeetGoogle({ settings, meetMode: mode, now: w.now, transport: w.googleTransport });
  let active = true;
  const deps: R1PublicGoogleBookingDeps = { config: { google: settings, meetMode: mode }, log: w.log,
    monotonicNow: w.monotonicNow, deadlineAt: 20000, active: () => active, sleep: w.sleep,
    randomUuid: () => BOOKING.toUpperCase(), ...(production ? {} : { google }) };
  if (production) setR1MeetGoogleTestSeams({ transport: w.googleTransport, now: w.now });
  const prepare = () => prepareR1PublicGoogleBooking(deps, INPUT);
  const deletes = () => w.timeline.filter((s) => s.startsWith('google:DELETE:'));
  const eventGets = () => w.timeline.filter((s) => s === `google:GET:${EVENT_PATH}`);
  const errors = () => w.logs.filter((entry) => entry.level === 'error');
  const noCommit = () => {
    expect(w.db.calls).toEqual([]); expect(w.queue).toEqual([]); expect(w.audits).toEqual([]);
    expect(w.db.tables.r1_meet_bookings).toEqual([]); expect(w.ashbyCalls).toEqual([]); expect(w.recallFake.calls).toEqual([]);
  };
  return { w, google, deps, prepare, deletes, eventGets, errors, noCommit, off: () => { active = false; } };
}
type Fixture = ReturnType<typeof fixture>;

/** Change only a one-shot wire answer, while still running the real parser/client and fake server. */
function change(mutate: (json: Record<string, any>) => void): PublicWorldGoogleScript {
  return async (_request, next) => {
    const response = await next();
    const json = JSON.parse(await response.text());
    mutate(json);
    return fakeGoogleResponse(response.status, json);
  };
}
function assertDeleted(h: Fixture) {
  expect(h.deletes()).toHaveLength(1);
  const call = h.w.googleFake.calls.find((c) => c.method === 'DELETE');
  expect(call?.query).toEqual({ sendUpdates: 'none' });
  expect(call?.path).toBe(EVENT_PATH);
  h.noCommit();
}
function assertNoInvitation(h: Fixture) {
  for (const call of h.w.googleFake.calls.filter((c) => c.path.startsWith(EVENTS_PATH))) {
    expect(call.query.sendUpdates === undefined || call.query.sendUpdates === 'none').toBe(true);
    expect(call.method).not.toBe('PATCH');
    const body = call.body as Record<string, unknown> | null;
    if (body !== null) { expect(body).not.toHaveProperty('attendees'); expect(body).not.toHaveProperty('displayName'); }
  }
}
function assertSafe(h: Fixture, value: unknown = UNAVAILABLE) {
  const rendered = inspect([h.w.logs, value], { depth: null });
  for (const secret of [h.w.typed.name, h.w.typed.email, h.w.typed.phone, h.w.onFile.email, h.w.onFile.phone,
    FAKE_GOOGLE_CLIENT_SECRET, FAKE_GOOGLE_REFRESH_TOKEN, ...h.w.googleFake.tokensIssued, BOOKING, EVENT,
    'meet.google.com', 'world.example.invalid']) expect(rendered).not.toContain(secret);
  for (const { meta } of h.w.logs) expect(Object.keys(meta).every((key) => ['error_category', 'error_type', 'http_status'].includes(key))).toBe(true);
}
async function seeded(h: Fixture) {
  await h.google.calendar.insertEvent({ id: EVENT, bookingId: BOOKING, requestId: BOOKING,
    summary: R1_MEET_PUBLIC_EVENT_SUMMARY, description: '', ...INPUT, withConference: h.deps.config.meetMode === 'calendar',
    location: h.deps.config.meetMode === 'space' ? 'https://meet.google.com/abc-defg-hij' : null });
  h.w.timeline.length = 0;
}

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  resetR1MeetGoogleCache(); vi.restoreAllMocks();
});

describe('Calendar preparation', () => {
  it('polls pending -> success; proves organizer, canonical conference and OPEN+ALL without inviting or committing', async () => {
    const h = fixture();
    const result = await h.prepare();
    expect(result).toEqual({ status: 'prepared', bookingId: BOOKING, eventId: EVENT, meetUrl: 'https://meet.google.com/aaa-baaa-aab' });
    expect(Object.isFrozen(result)).toBe(true);
    expect(h.eventGets()).toHaveLength(1); expect(h.deletes()).toEqual([]);
    const inserted = h.w.googleFake.calls.find((c) => c.method === 'POST' && c.path === EVENTS_PATH)!;
    expect(inserted.query).toEqual({ conferenceDataVersion: '1', sendUpdates: 'none' });
    expect(inserted.body).toEqual({ id: EVENT, summary: R1_MEET_PUBLIC_EVENT_SUMMARY, description: '',
      start: { dateTime: INPUT.startAt, timeZone: 'Asia/Kolkata' }, end: { dateTime: INPUT.endAt, timeZone: 'Asia/Kolkata' },
      conferenceData: { createRequest: { requestId: BOOKING, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
      guestsCanInviteOthers: false, guestsCanModify: false, guestsCanSeeOtherGuests: false,
      reminders: { useDefault: false, overrides: [] }, extendedProperties: { private: { hello_booking_id: BOOKING } } });
    expect(h.w.timeline.slice(-3)).toEqual(['google:GET:/v2/spaces/aaa-baaa-aab', `google:PATCH:${SPACE_PATH}`, `google:GET:${SPACE_PATH}`]);
    expect([...h.w.googleFake.spaces.values()][0]).toMatchObject({ accessType: 'OPEN', entryPointAccess: 'ALL' });
    expect(h.errors()).toEqual([]); h.noCommit(); assertNoInvitation(h); assertSafe(h);
  });

  it('accepts success on insert with a normalized URL, equivalent zoned slot, and an already-OPEN fresh read', async () => {
    const h = fixture();
    h.w.scriptGoogle('POST', EVENTS_PATH, change((j) => {
      const s = [...h.w.googleFake.spaces.values()][0]; s.accessType = 'OPEN';
      j.start.dateTime = '2030-01-01T11:30:00+05:30'; j.end.dateTime = '2030-01-01T12:15:00+05:30';
      j.conferenceData.createRequest.status.statusCode = 'success'; j.conferenceData.conferenceId = s.meetingCode;
      j.hangoutLink = `HTTPS://MEET.GOOGLE.COM/${s.meetingCode.toUpperCase()}/?authuser=0#ignored`;
    }));
    expect(await h.prepare()).toMatchObject({ status: 'prepared' });
    expect(h.eventGets()).toEqual([]);
    expect(h.w.timeline.filter((s) => s.startsWith('google:PATCH:'))).toEqual([]);
    expect(h.w.timeline.at(-1)).toBe('google:GET:/v2/spaces/aaa-baaa-aab');
    h.noCommit(); assertNoInvitation(h);
  });

  it('exhausts exactly 10 GETs with nine bounded waits and compensates', async () => {
    const h = fixture();
    const original = h.google.calendar.getEvent.bind(h.google.calendar);
    vi.spyOn(h.google.calendar, 'getEvent').mockImplementation(async (id) => ({ ...(await original(id))!, conferenceStatus: 'pending', hangoutLink: null, conferenceId: null }));
    expect(await h.prepare()).toEqual(UNAVAILABLE);
    expect(h.eventGets()).toHaveLength(10); expect(h.w.sleeps).toEqual(Array(9).fill(250));
    expect(h.errors()[0].meta.error_type).toBe('conference_timeout'); assertDeleted(h);
  });

  it('uses injected poll bounds and reaches success on the tenth GET', async () => {
    const h = fixture(); let gets = 0;
    const original = h.google.calendar.getEvent.bind(h.google.calendar);
    vi.spyOn(h.google.calendar, 'getEvent').mockImplementation(async (id) => {
      const e = (await original(id))!;
      return ++gets < 10 ? { ...e, conferenceStatus: 'pending', hangoutLink: null, conferenceId: null } : e;
    });
    expect(await prepareR1PublicGoogleBooking({ ...h.deps, pollIntervalMs: 10 }, INPUT)).toMatchObject({ status: 'prepared' });
    expect(h.eventGets()).toHaveLength(10); expect(h.w.sleeps).toEqual(Array(9).fill(10));
  });

  it.each([
    ['conference failure', (j: any) => { j.conferenceData.createRequest.status.statusCode = 'failure'; }],
    ['missing conference', (j: any) => { delete j.conferenceData; }],
    ['missing link', (j: any) => { delete j.hangoutLink; }],
    ['unsafe link', (j: any) => { j.hangoutLink = 'https://meet.google.com.evil.invalid/abc-defg-hij'; }],
    ['mismatched conference code', (j: any) => { j.conferenceData.conferenceId = 'abc-defg-hij'; }],
    ['missing conference code', (j: any) => { delete j.conferenceData.conferenceId; }],
  ])('refuses %s and never reaches a commit', async (_label, mutate) => {
    const h = fixture(); h.w.scriptGoogle('GET', EVENT_PATH, change(mutate));
    expect(await h.prepare()).toEqual(UNAVAILABLE); assertDeleted(h); assertSafe(h); assertNoInvitation(h);
  });

  it.each(['insert', 'poll'] as const)('checks wrong organizer on %s before subsequent work', async (where) => {
    const h = fixture(); h.w.scriptGoogle(where === 'insert' ? 'POST' : 'GET', where === 'insert' ? EVENTS_PATH : EVENT_PATH,
      change((j) => { j.organizer.email = 'other@wrong.invalid'; }));
    expect(await h.prepare()).toEqual(UNAVAILABLE);
    expect(h.errors()[0].meta).toEqual({ error_category: ALERTS.organizerMismatch, error_type: 'organizer_mismatch' });
    expect(h.eventGets()).toHaveLength(where === 'insert' ? 0 : 1); assertDeleted(h);
  });

  const eventChanges: [string, (j: any) => void][] = [
    ['wrong id', (j) => { j.id = 'a'.repeat(32); }],
    ['cancelled', (j) => { j.status = 'cancelled'; }],
    ['unknown status', (j) => { j.status = 'unknown'; }],
    ['attendee', (j) => { j.attendees = [{ email: 'someone@existing.invalid' }]; }],
    ['wrong start', (j) => { j.start.dateTime = '2030-01-01T07:00:00Z'; }],
    ['wrong end', (j) => { j.end.dateTime = '2030-01-01T07:45:00Z'; }],
    ['missing slot', (j) => { delete j.start; }],
  ];
  it.each(eventChanges)('validates insert %s before polling', async (_label, mutate) => {
    const h = fixture(); h.w.scriptGoogle('POST', EVENTS_PATH, change(mutate));
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.eventGets()).toEqual([]); assertDeleted(h);
  });
  it.each(eventChanges)('validates 409 adoption %s and compensates', async (_label, mutate) => {
    const h = fixture(); await seeded(h); h.w.scriptGoogle('GET', EVENT_PATH, change(mutate));
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.eventGets()).toHaveLength(1); assertDeleted(h);
  });

  it('adopts exactly the expected attendee-free event on 409', async () => {
    const h = fixture(); await seeded(h);
    expect(await h.prepare()).toMatchObject({ status: 'prepared', bookingId: BOOKING });
    expect(h.eventGets()).toHaveLength(1); expect(h.deletes()).toEqual([]); h.noCommit(); assertNoInvitation(h);
  });
  it('refuses missing 409 adoption', async () => {
    const h = fixture(); vi.spyOn(h.google.calendar, 'insertEvent').mockRejectedValue(new GoogleError('already_exists', { httpStatus: 409 }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); assertDeleted(h);
  });
  it('counts the adoption GET toward the ten-GET bound', async () => {
    const h = fixture(); await seeded(h);
    const original = h.google.calendar.getEvent.bind(h.google.calendar);
    vi.spyOn(h.google.calendar, 'getEvent').mockImplementation(async (id) => ({ ...(await original(id))!, conferenceStatus: 'pending' }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.eventGets()).toHaveLength(10); assertDeleted(h);
  });
  it('refuses an adopted event on another organizer calendar', async () => {
    const h = fixture(); await seeded(h);
    h.w.scriptGoogle('GET', EVENT_PATH, change((j) => { j.organizer.email = 'other@wrong.invalid'; }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.errors()[0].meta.error_category).toBe(ALERTS.organizerMismatch); assertDeleted(h);
  });
  it('revalidates event identity on later polling reads', async () => {
    const h = fixture(); h.w.scriptGoogle('GET', EVENT_PATH, change((j) => { j.attendees = [{ email: h.w.onFile.email }]; }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); assertDeleted(h);
  });
});

describe('OPEN plus ALL proof in both modes', () => {
  it.each(['calendar', 'space'] as const)('%s performs fresh readback, repairs TRUSTED, and re-reads by the same name', async (mode) => {
    const h = fixture(mode);
    if (mode === 'space') h.w.scriptGoogle('POST', '/v2/spaces', async (_req, next) => {
      const r = await next(); [...h.w.googleFake.spaces.values()][0].accessType = 'TRUSTED'; return r;
    });
    expect(await h.prepare()).toMatchObject({ status: 'prepared' });
    expect(h.w.timeline.slice(-2)).toEqual([`google:PATCH:${SPACE_PATH}`, `google:GET:${SPACE_PATH}`]);
    assertNoInvitation(h); h.noCommit();
  });

  it.each(['calendar', 'space'] as const)('%s refuses a lying OPEN patch readback', async (mode) => {
    const h = fixture(mode);
    const original = h.google.meet.getSpace.bind(h.google.meet);
    vi.spyOn(h.google.meet, 'getSpace').mockImplementation(async (id) => ({ ...(await original(id))!, accessType: 'TRUSTED' }));
    expect(await h.prepare()).toEqual(UNAVAILABLE);
    expect(h.errors()[0].meta).toMatchObject({ error_category: ALERTS.meetNotOpen, error_type: 'not_open' }); assertDeleted(h);
  });

  it.each(['calendar', 'space'] as const)('%s refuses missing space', async (mode) => {
    const h = fixture(mode); vi.spyOn(h.google.meet, 'getSpace').mockResolvedValue(null);
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.errors()[0].meta.error_category).toBe(ALERTS.meetNotOpen); assertDeleted(h);
  });
  it.each(['OPEN', 'TRUSTED'] as const)('refuses %s with CREATOR_APP_ONLY (accessType patch cannot repair entry points)', async (accessType) => {
    const h = fixture();
    h.w.scriptGoogle('POST', EVENTS_PATH, async (_req, next) => {
      const r = await next(); Object.assign([...h.w.googleFake.spaces.values()][0], { accessType, entryPointAccess: 'CREATOR_APP_ONLY' }); return r;
    });
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.errors()[0].meta.error_type).toBe('not_open'); assertDeleted(h);
    expect(h.w.googleFake.calls.filter((c) => c.method === 'PATCH').every((c) =>
      c.query.updateMask === 'config.accessType' && JSON.stringify(c.body) === JSON.stringify({ config: { accessType: 'OPEN' } }))).toBe(true);
  });

  const badSpaces: [string, Partial<GoogleMeetSpace>][] = [
    ['cross space code', { meetingCode: 'abc-defg-hij' }],
    ['cross space URI', { meetingUri: 'https://meet.google.com/abc-defg-hij' }],
    ['unsafe URI', { meetingUri: 'http://meet.google.com/abc-defg-hij' }],
    ['missing code', { meetingCode: null }], ['missing URI', { meetingUri: null }],
    ['bad name', { name: 'spaces/../../evil' }], ['missing entry access', { entryPointAccess: null }],
  ];
  it.each(badSpaces)('refuses %s in fresh space read', async (_label, patch) => {
    const h = fixture(); const original = h.google.meet.getSpace.bind(h.google.meet);
    vi.spyOn(h.google.meet, 'getSpace').mockImplementation(async (id) => ({ ...(await original(id))!, ...patch }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); assertDeleted(h); assertSafe(h);
  });

  it.each(['calendar', 'space'] as const)('%s rejects a changed resource name after the OPEN patch', async (mode) => {
    const h = fixture(mode); const original = h.google.meet.getSpace.bind(h.google.meet); let n = 0;
    vi.spyOn(h.google.meet, 'getSpace').mockImplementation(async (id) => ({ ...(await original(id))!,
      ...(n++ === 0 ? { accessType: 'TRUSTED' } : { name: 'spaces/different' }) }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); assertDeleted(h);
  });

  it('requires patch response identity even when later readback might have been correct', async () => {
    const h = fixture(); const original = h.google.meet.makeSpaceOpen.bind(h.google.meet);
    vi.spyOn(h.google.meet, 'makeSpaceOpen').mockImplementation(async (id) => ({ ...(await original(id)), meetingCode: 'abc-defg-hij' }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); assertDeleted(h);
  });

  it('space mode inserts location without conference; a missing hangoutLink is expected', async () => {
    const h = fixture('space'); const result = await h.prepare();
    expect(result).toMatchObject({ status: 'prepared' });
    const event = h.w.googleFake.events.get(EVENT)!;
    expect(event.conference).toBeNull(); expect(event.fields.location).toBe((result as R1PublicPreparedGoogleBooking).meetUrl);
    expect(h.eventGets()).toEqual([]); expect(h.w.timeline.at(-1)).toBe(`google:GET:${SPACE_PATH}`);
    expect(h.w.timeline.filter((s) => s.startsWith('google:PATCH:'))).toEqual([]); assertNoInvitation(h);
  });
  it('space mode rejects a conflicting conference link on insert', async () => {
    const h = fixture('space'); h.w.scriptGoogle('POST', EVENTS_PATH, change((j) => { j.hangoutLink = 'https://meet.google.com/abc-defg-hij'; }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); assertDeleted(h);
  });
  it('space mode refuses 409 because the closed event reader cannot prove its location', async () => {
    const h = fixture('space'); await seeded(h);
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.errors()[0].meta.error_type).toBe('space_event_conflict'); assertDeleted(h);
  });
  it.each([
    ['bad link', { meetingUri: 'https://bad.invalid/abc-defg-hij' }],
    ['cross code', { meetingCode: 'abc-defg-hij' }],
    ['bad name', { name: 'invalid' }],
  ] as const)('space mode refuses created space with %s before insert, without event deletion', async (_label, patch) => {
    const h = fixture('space'); const original = h.google.meet.createOpenSpace.bind(h.google.meet);
    vi.spyOn(h.google.meet, 'createOpenSpace').mockImplementation(async () => ({ ...(await original()), ...patch }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.deletes()).toEqual([]); expect(h.w.googleFake.events.size).toBe(0); h.noCommit();
  });
});

describe('Google error taxonomy, deadlines and compensation', () => {
  it.each(GOOGLE_ERROR_CODES)('closes insert error %s, never retries it, and compensates possible creation', async (code) => {
    const h = fixture();
    const insert = vi.spyOn(h.google.calendar, 'insertEvent').mockRejectedValue(new GoogleError(code, { operation: 'calendar.insert', httpStatus: 403 }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(insert).toHaveBeenCalledTimes(1); assertDeleted(h); assertSafe(h);
    const primary = h.errors()[0].meta;
    expect(primary.error_category).toBe(['auth_revoked', 'unauthorized'].includes(code) ? ALERTS.googleAuthFailed : ALERTS.setupError);
    expect(primary.error_type).toBe(code === 'already_exists' ? 'event_invalid' : code);
    expect(primary.http_status).toBe(code === 'already_exists' ? undefined : 403);
  });
  it.each(GOOGLE_ERROR_CODES)('compensates post-insert space failure %s exactly once', async (code) => {
    const h = fixture(); vi.spyOn(h.google.meet, 'getSpace').mockRejectedValue(new GoogleError(code, { operation: 'meet.get' }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); assertDeleted(h); assertSafe(h);
  });
  it.each(GOOGLE_ERROR_CODES)('does not delete before insert on space-create error %s', async (code) => {
    const h = fixture('space'); vi.spyOn(h.google.meet, 'createOpenSpace').mockRejectedValue(new GoogleError(code, { operation: 'meet.create' }));
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.deletes()).toEqual([]); expect(h.w.googleFake.events.size).toBe(0); h.noCommit();
  });
  it.each(['timeout', 'unavailable', 'malformed_response'] as const)('deletes after insert actually succeeded but answered %s', async (code) => {
    const h = fixture(); const original = h.google.calendar.insertEvent.bind(h.google.calendar);
    vi.spyOn(h.google.calendar, 'insertEvent').mockImplementation(async (input) => { await original(input); throw new GoogleError(code); });
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.w.googleFake.events.get(EVENT)?.deleted).toBe(true); assertDeleted(h);
  });
  it('strips malicious vendor exceptions from every log/error and keeps one closed cleanup line', async () => {
    const h = fixture(); const privateText = [h.w.typed.name, h.w.typed.email, h.w.typed.phone, FAKE_GOOGLE_REFRESH_TOKEN,
      'https://meet.google.com/abc-defg-hij'].join(' ');
    vi.spyOn(h.google.calendar, 'insertEvent').mockRejectedValue(new Error(privateText));
    vi.spyOn(h.google.calendar, 'deleteEvent').mockRejectedValue(new Error(privateText));
    const result = await h.prepare(); expect(result).toEqual(UNAVAILABLE); expect(h.errors()).toHaveLength(2);
    expect(h.errors()[1].meta).toEqual({ error_category: ALERTS.setupError, error_type: 'cleanup_failed' });
    expect(r1PublicError('temporarily_unavailable')).toEqual({ status: 503,
      headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' }, body: { error: 'temporarily_unavailable' } });
    assertSafe(h, result); h.noCommit();
  });
  it('failed cleanup preserves the primary organizer category and adds only closed cleanup metadata', async () => {
    const h = fixture(); h.w.scriptGoogle('POST', EVENTS_PATH, change((j) => { j.organizer.email = h.w.typed.email; }));
    vi.spyOn(h.google.calendar, 'deleteEvent').mockRejectedValue(new GoogleError('quota', { operation: 'calendar.delete', httpStatus: 429, retryAfterMs: 10000 }));
    expect(await h.prepare()).toEqual(UNAVAILABLE);
    expect(h.errors().map((l) => l.meta)).toEqual([
      { error_category: ALERTS.organizerMismatch, error_type: 'organizer_mismatch' },
      { error_category: ALERTS.setupError, error_type: 'cleanup:quota', http_status: 429 },
    ]); assertSafe(h);
  });

  it('compensation is explicitly idempotent, even with flags off and the request expired', async () => {
    const h = fixture(); expect(await h.prepare()).toMatchObject({ status: 'prepared' });
    h.off(); h.w.advance(21000);
    expect(await compensateR1PublicGoogleBooking(h.deps, EVENT)).toBe(true);
    expect(await compensateR1PublicGoogleBooking(h.deps, EVENT)).toBe(true);
    expect(h.w.googleFake.calls.filter((c) => c.method === 'DELETE').map((c) => c.query)).toEqual([{ sendUpdates: 'none' }, { sendUpdates: 'none' }]);
  });

  it.each(['inactive', 'expired', 'bad input', 'bad UUID', 'bad bounds'] as const)('does no vendor work before insert when %s', async (why) => {
    const h = fixture(); let deps = h.deps; let input: any = INPUT;
    if (why === 'inactive') h.off();
    if (why === 'expired') h.w.advance(20000);
    if (why === 'bad input') input = { ...INPUT, attendeeEmail: h.w.typed.email };
    if (why === 'bad UUID') deps = { ...deps, randomUuid: () => h.w.typed.email };
    if (why === 'bad bounds') deps = { ...deps, maxPollGets: 11 };
    expect(await prepareR1PublicGoogleBooking(deps, input)).toEqual(UNAVAILABLE);
    expect(h.w.timeline).toEqual([]); h.noCommit(); assertSafe(h);
  });
  it.each(['insert', 'event get', 'space get', 'space patch', 'space readback', 'space create'] as const)('rejects late %s answers without later booking work', async (where) => {
    const h = fixture(where === 'space create' ? 'space' : 'calendar');
    if (where === 'insert') h.w.scriptGoogle('POST', EVENTS_PATH, async (_req, next) => { const r = await next(); h.w.advance(20000); return r; });
    if (where === 'event get') h.w.scriptGoogle('GET', EVENT_PATH, async (_req, next) => { const r = await next(); h.w.advance(20000); return r; });
    if (where === 'space get') h.w.scriptGoogle('GET', '/v2/spaces/aaa-baaa-aab', async (_req, next) => { const r = await next(); h.w.advance(20000); return r; });
    if (where === 'space patch') h.w.scriptGoogle('PATCH', SPACE_PATH, async (_req, next) => { const r = await next(); h.w.advance(20000); return r; });
    if (where === 'space readback') h.w.scriptGoogle('GET', SPACE_PATH, async (_req, next) => { const r = await next(); h.w.advance(20000); return r; });
    if (where === 'space create') h.w.scriptGoogle('POST', '/v2/spaces', async (_req, next) => { const r = await next(); h.w.advance(20000); return r; });
    expect(await h.prepare()).toEqual(UNAVAILABLE);
    if (where === 'space create') expect(h.deletes()).toEqual([]); else assertDeleted(h);
    const afterExpiry = h.w.timeline.slice(h.w.timeline.findIndex((s) => s.startsWith('google:DELETE:')));
    if (where !== 'space create') expect(afterExpiry).toEqual([`google:DELETE:${EVENT_PATH}`]);
    expect(h.errors()[0].meta.error_type).toBe('deadline'); h.noCommit();
  });
  it('checks budget before each poll wait and never starts a GET after a late sleep', async () => {
    const h = fixture(); const original = h.google.calendar.getEvent.bind(h.google.calendar);
    vi.spyOn(h.google.calendar, 'getEvent').mockImplementation(async (id) => ({ ...(await original(id))!, conferenceStatus: 'pending' }));
    expect(await prepareR1PublicGoogleBooking({ ...h.deps, deadlineAt: 250 }, INPUT)).toEqual(UNAVAILABLE);
    expect(h.w.sleeps).toEqual([]); expect(h.eventGets()).toHaveLength(1); assertDeleted(h);
    const later = fixture(); const laterGet = later.google.calendar.getEvent.bind(later.google.calendar);
    vi.spyOn(later.google.calendar, 'getEvent').mockImplementation(async (id) => ({ ...(await laterGet(id))!, conferenceStatus: 'pending' }));
    expect(await prepareR1PublicGoogleBooking({ ...later.deps, sleep: async () => { later.w.advance(20001); } }, INPUT)).toEqual(UNAVAILABLE);
    expect(later.eventGets()).toHaveLength(1); assertDeleted(later);
  });
  it('awaits an in-flight insertion to settle before responding/cleanup; no detached success', async () => {
    const h = fixture(); let release!: (r: GoogleTransportResponse) => void; let inserted!: () => void;
    const reached = new Promise<void>((r) => { inserted = r; });
    h.w.scriptGoogle('POST', EVENTS_PATH, async (_req, next) => {
      const response = await next(); inserted(); return new Promise<GoogleTransportResponse>((resolve) => { release = () => resolve(response); });
    });
    let settled = false; const pending = h.prepare().then((r) => { settled = true; return r; });
    await reached; h.w.advance(20001); await Promise.resolve();
    expect(settled).toBe(false); expect(h.deletes()).toEqual([]);
    release(fakeGoogleResponse(200));
    expect(await pending).toEqual(UNAVAILABLE); assertDeleted(h);
  });
  it('rechecks the flag after insertion and compensates without continuing', async () => {
    const h = fixture(); h.w.scriptGoogle('POST', EVENTS_PATH, async (_req, next) => { const r = await next(); h.off(); return r; });
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(h.eventGets()).toEqual([]); assertDeleted(h);
  });

  it.each(['calendar', 'space'] as const)('production factory uses existing shared tokens and short API bounds in %s mode', async (mode) => {
    const h = fixture(mode, true); const timeouts: { path: string; timeout: number }[] = [];
    setR1MeetGoogleTestSeams({ now: h.w.now, transport: async (req) => { timeouts.push({ path: new URL(req.url).pathname, timeout: req.timeoutMs }); return h.w.googleTransport(req); } });
    expect(await h.prepare()).toMatchObject({ status: 'prepared' });
    expect(timeouts.filter((r) => r.path !== '/token').every((r) => r.timeout === 5000)).toBe(true);
    expect(timeouts.filter((r) => r.path === '/token')).toEqual([{ path: '/token', timeout: 10000 }]);
    expect(await compensateR1PublicGoogleBooking(h.deps, EVENT)).toBe(true);
    expect(h.w.googleFake.tokensIssued).toHaveLength(1);
    expect(h.w.logs.some((l) => l.meta.error_type === 'token.refresh')).toBe(true); assertSafe(h); h.noCommit();
  });
  it('revoked grant is closed and shares the refusal cache with subsequent production callers', async () => {
    const h = fixture('calendar', true); h.w.googleFake.revokeRefreshToken();
    expect(await h.prepare()).toEqual(UNAVAILABLE); expect(await h.prepare()).toEqual(UNAVAILABLE);
    expect(h.w.timeline.filter((s) => s === 'google:POST:/token')).toHaveLength(1);
    expect(h.errors().filter((l) => l.meta.error_category === ALERTS.googleAuthFailed)).toHaveLength(2);
    expect(h.w.googleFake.events.size).toBe(0); assertSafe(h); h.noCommit();
  });
});
