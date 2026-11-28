import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { r1PublicBookSchema, r1PublicManageSchema, r1PublicMoveSchema, r1PublicCancelSchema, r1PublicReconsentSchema,
  r1PublicConsentSchema, readR1PublicBody } from '../lib/r1/meet/public/schemas.js';
import { r1PublicError, r1PublicRefuse, r1PublicPrivacyFloor, r1PublicRefusalCode, r1PublicBooked, r1PublicMoved,
  r1PublicManaged, r1PublicCancelled, r1PublicConsented, r1PublicSlots, sendR1PublicAnswer } from '../lib/r1/meet/public/http.js';
import { loadR1PublicUsableTemplate, r1PublicConsentTemplate } from '../lib/r1/meet/public/consent-template.js';
import { R1_PUBLIC_CREATE_CODES, R1_PUBLIC_MOVE_CODES, R1_PUBLIC_CANCEL_CODES, R1_PUBLIC_RECONSENT_CODES } from '../lib/r1/meet/public/store.js';
import { mintR1MeetGridToken } from '../lib/r1/meet/public/tokens.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';

function body() {
  const w = createR1MeetPublicBookingWorld(), input = w.createInput();
  const token = Buffer.alloc(32, 7).toString('base64url');
  const consent = { template_version: w.template.version, consents: ['ai_interview'], in_india: true };
  return { w, token, consent, book: { request_id: input.requestId, ...w.typed, slot_start: input.startAt,
    grid_token: mintR1MeetGridToken(w.now(), w.source)!, consent, website: '' } };
}
describe('public bodies', () => {
  it('accepts exactly the five closed schemas, including lexical nonmatches', () => {
    const { book, token, consent } = body();
    expect(readR1PublicBody(r1PublicBookSchema, { ...book, email: '???', phone: '?' })).not.toBeNull();
    expect(readR1PublicBody(r1PublicBookSchema, { ...book, slot_start: '2030-01-01T12:00:00+05:30' })).not.toBeNull();
    for (const [schema, value] of [[r1PublicBookSchema, book], [r1PublicManageSchema, { token }],
      [r1PublicMoveSchema, { token, slot_start: book.slot_start, grid_token: book.grid_token }],
      [r1PublicCancelSchema, { token, withdraw_consent: false }], [r1PublicReconsentSchema, { token, consent }]] as const) {
      expect(readR1PublicBody(schema as typeof r1PublicBookSchema, value)).toEqual(value);
      for (const invalid of [null, undefined, [], [value], 'body', { ...value, private: 'marker' }]) {
        expect(readR1PublicBody(schema as typeof r1PublicBookSchema, invalid)).toBeNull();
      }
      for (const key of Object.keys(value)) { const missing = { ...value } as Record<string, unknown>; delete missing[key];
        expect(readR1PublicBody(schema as typeof r1PublicBookSchema, missing)).toBeNull(); }
    }
  });
  it.each([
    ['name', '', false], ['name', 'x'.repeat(100), true], ['name', 'x'.repeat(101), false],
    ['email', 'xx', false], ['email', 'x'.repeat(254), true], ['email', 'x'.repeat(255), false],
    ['phone', '', false], ['phone', 'x'.repeat(32), true], ['phone', 'x'.repeat(33), false],
    ['website', 'x'.repeat(200), true], ['website', 'x'.repeat(201), false],
    ['request_id', 'not-a-uuid', false], ['slot_start', '2030-01-01T12:00:00', false],
    ['slot_start', 'garbage', false], ['grid_token', 'g1.' + '1'.repeat(13) + '.' + 'x'.repeat(43) + '=', false],
    ['slot_start', '2030-02-30T12:00:00Z', false], ['slot_start', '2030-01-01T24:00:00Z', false],
  ])('%s bound and syntax', (key, value, ok) => {
    expect(readR1PublicBody(r1PublicBookSchema, { ...body().book, [key as string]: value }) !== null).toBe(ok);
  });
  it('consent grants enforce identifiers, uniqueness and all bounds without requiring India true during lexical validation', () => {
    const { consent } = body();
    for (const patch of [{ template_version: '' }, { template_version: 'x'.repeat(65) }, { consents: [] },
      { consents: Array.from({ length: 9 }, (_, i) => `c${i}`) }, { consents: ['a', 'a'] },
      { consents: ['Bad'] }, { consents: ['a-b'] }, { consents: ['a'.repeat(65)] },
      { consents: [3] }, { in_india: 'true' }, { typed_email: 'marker' }]) {
      expect(readR1PublicBody(r1PublicConsentSchema, { ...consent, ...patch })).toBeNull();
    }
    expect(readR1PublicBody(r1PublicConsentSchema, { ...consent, template_version: 'x'.repeat(64), consents: ['a'.repeat(64)], in_india: false })).not.toBeNull();
    expect(readR1PublicBody(r1PublicConsentSchema, { ...consent, consents: Array.from({ length: 8 }, (_, i) => `c${i}`) })).not.toBeNull();
    for (const token of ['', 'x'.repeat(42), 'x'.repeat(44), 'x'.repeat(42) + '=', 'x'.repeat(42) + '!']) expect(readR1PublicBody(r1PublicManageSchema, { token })).toBeNull();
    expect(readR1PublicBody(r1PublicCancelSchema, { token: body().token, withdraw_consent: 'false' })).toBeNull();
  });
});
describe('HTTP privacy boundary', () => {
  it.each([[0, 2000], [1999, 1], [2000, 0], [2500, 0], [9000, 0]])('elapsed %i waits %i', async (elapsed, wait) => {
    const { w } = body(); w.advance(elapsed);
    const timing = { startedAt: 0, monotonicNow: w.monotonicNow, sleep: w.sleep };
    const result = await r1PublicRefuse('not_found', timing);
    expect(w.sleeps).toEqual(wait ? [wait] : []); expect(w.monotonicNow()).toBe(Math.max(2000, elapsed));
    expect(result).toEqual({ status: 404, headers: { 'Cache-Control': 'no-store' }, body: { error: 'not_found' } });
  });
  it('already_booked uses the same floor; other errors have no privacy delay', async () => {
    const { w } = body(), timing = { startedAt: 0, monotonicNow: w.monotonicNow, sleep: w.sleep };
    expect((await r1PublicRefuse('already_booked', timing)).body).toEqual({ error: 'already_booked' });
    expect(w.sleeps).toEqual([2000]);
    await r1PublicRefuse('temporarily_unavailable', timing); expect(w.sleeps).toEqual([2000]);
    await expect(r1PublicPrivacyFloor({ ...timing, startedAt: 3000 })).rejects.toThrow('r1_public_clock_invalid');
  });
  it('closed errors apply exact statuses and headers; unknowns and exceptions cannot be reflected', () => {
    const cases = { booking_disabled: 503, temporarily_unavailable: 503, invalid_request: 400, not_found: 404,
      already_booked: 409, slot_unavailable: 409, move_not_allowed: 409, cancel_not_allowed: 409 } as const;
    for (const [word, status] of Object.entries(cases)) {
      const result = r1PublicError(word as keyof typeof cases);
      expect(result.status).toBe(status); expect(result.body).toEqual({ error: word });
      expect(result.headers).toEqual(word === 'temporarily_unavailable' ? { 'Cache-Control': 'no-store', 'Retry-After': '60' } : { 'Cache-Control': 'no-store' });
    }
    expect(r1PublicError('consent_stale', '2030-01').body).toEqual({ error: 'consent_stale', template_version: '2030-01' });
    for (const version of [undefined, '', 'x'.repeat(65)]) expect(r1PublicError('consent_stale', version)).toEqual(r1PublicError('temporarily_unavailable'));
    for (const error of ['private-marker', new Error('private-marker'), { marker: 'private-marker' }]) expect(r1PublicError(error as never)).toEqual(r1PublicError('temporarily_unavailable'));
  });
  it('success projections copy only contracted fields, including replay and manageable status families', () => {
    const { w } = body(), input = w.createInput(), slot = { booking_id: input.bookingId, start_at: input.startAt, end_at: input.endAt, meet_url: input.meetUrl };
    expect(r1PublicBooked(slot).body).toEqual({ status: 'booked', start_at: input.startAt, end_at: input.endAt });
    expect(r1PublicMoved(slot).body).toEqual({ status: 'moved', start_at: input.startAt, end_at: input.endAt });
    expect(r1PublicCancelled().body).toEqual({ status: 'cancelled' }); expect(r1PublicConsented().body).toEqual({ status: 'consented' });
    for (const booking_status of ['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'] as const) {
      const result = r1PublicManaged({ status: 'ok', ...slot, booking_status, version: 5, has_bot: true, can_move: false, can_cancel: false, moves_left: 0, consent_current: true });
      expect(Object.keys(result.body).sort()).toEqual(['state', 'start_at', 'end_at', 'can_move', 'can_cancel', 'moves_left', 'consent_current'].sort());
      expect(result.body.state).toBe(['pending', 'blocked', 'bot_scheduled'].includes(booking_status) ? 'booked' : 'in_progress');
    }
    const result = r1PublicSlots({ seats: 2, publicDayLimit: 20, botDayLimit: 20, fullyBooked: false,
      days: [{ date: '2030-01-01', slots: [{ startAt: input.startAt, endAt: input.endAt, istDate: '2030-01-01', available: true, reason: 'open' }] }] }, 45, input.nowIso, 'grid');
    expect(result.body.days).toEqual([{ date: '2030-01-01', slots: [{ start_at: input.startAt, end_at: input.endAt, available: true }] }]);
    for (const marker of ['booking_id', 'meet_url', 'seats', 'reason', 'publicDayLimit']) expect(JSON.stringify(result)).not.toContain(marker);
  });
  it('maps every known SQL refusal and fails closed for unknown SQL words', () => {
    for (const code of R1_PUBLIC_CREATE_CODES) {
      const expected = code === 'already_booked' ? 'already_booked' : ['disabled', 'paused', 'role_not_configured', 'consent_template_unavailable', 'created_by_unknown'].includes(code) ? 'temporarily_unavailable'
        : ['capacity_exhausted', 'slot_full', 'day_full', 'in_past', 'slot_too_far'].includes(code) ? 'slot_unavailable'
        : code === 'consent_stale' ? 'consent_stale' : code === 'consent_incomplete' ? 'invalid_request' : 'not_found';
      expect(r1PublicRefusalCode('book', code)).toBe(expected);
    }
    for (const code of R1_PUBLIC_MOVE_CODES) expect(r1PublicRefusalCode('move', code)).toBe(code === 'not_found' ? 'not_found' : ['slot_full', 'day_full', 'in_past', 'slot_too_far'].includes(code) ? 'slot_unavailable' : 'move_not_allowed');
    for (const code of R1_PUBLIC_CANCEL_CODES) expect(r1PublicRefusalCode('cancel', code)).toBe(code === 'not_found' ? 'not_found' : 'cancel_not_allowed');
    for (const code of R1_PUBLIC_RECONSENT_CODES) expect(r1PublicRefusalCode('reconsent', code)).toBe(code === 'not_found' ? 'not_found' : code === 'consent_stale' ? 'consent_stale' : code === 'consent_incomplete' ? 'invalid_request' : 'cancel_not_allowed');
    for (const operation of ['book', 'move', 'cancel', 'reconsent'] as const) expect(r1PublicRefusalCode(operation, 'invalid_request')).toBe('temporarily_unavailable');
  });
  it('sends exact wire bodies with no-store and Retry-After', async () => {
    const app = express(); app.get('/', (_req, res) => sendR1PublicAnswer(res, r1PublicError('temporarily_unavailable')));
    const result = await request(app).get('/'); expect(result.status).toBe(503);
    expect(result.headers['cache-control']).toBe('no-store'); expect(result.headers['retry-after']).toBe('60');
    expect(result.body).toEqual({ error: 'temporarily_unavailable' });
  });
  it('library imports alone perform no DB, network or queue work', async () => {
    vi.resetModules();
    const trip = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network_forbidden'));
    const db = vi.fn(() => { throw new Error('database_import_forbidden'); });
    const queue = vi.fn(() => { throw new Error('queue_import_forbidden'); });
    vi.doMock('../lib/supabase.js', db);
    vi.doMock('../lib/queue/index.js', queue);
    try {
      await import('../lib/r1/meet/public/tokens.js'); await import('../lib/r1/meet/public/schemas.js');
      await import('../lib/r1/meet/public/store.js'); await import('../lib/r1/meet/public/http.js'); await import('../lib/r1/meet/public/consent-template.js');
      expect(trip).not.toHaveBeenCalled();
      expect(db).not.toHaveBeenCalled(); expect(queue).not.toHaveBeenCalled();
    } finally { trip.mockRestore(); vi.doUnmock('../lib/supabase.js'); vi.doUnmock('../lib/queue/index.js'); }
  });
});
describe('usable public consent notice', () => {
  it('serves only the newest cross-locale notice, without template id, using existing item labels', async () => {
    const { w } = body(), template = await loadR1PublicUsableTemplate(w.client);
    const result = r1PublicConsentTemplate(template!);
    expect(result.required_consents).toEqual(['ai_interview']); expect(result.locale).toBe('en-IN'); expect(result).not.toHaveProperty('id');
    expect(result.consent_items?.[0]?.label).toContain('AI interviewer');
    expect(r1PublicConsentTemplate({ ...template!, required_consents: ['unlabelled'] })).not.toHaveProperty('consent_items');
  });
  it('empty, malformed, missing and mismatched-locale notices fail closed', async () => {
    const { w } = body();
    w.db.tables.interview_round_consent_templates.push({ ...w.template, id: w.personId, locale: 'en-IN-x-staff', version: '2030-02' });
    expect(await loadR1PublicUsableTemplate(w.client)).toBeNull();
    w.db.tables.interview_round_consent_templates.pop();
    for (const required of [[], ['a', 'a'], ['Bad'], Array.from({ length: 9 }, (_, i) => `c${i}`)]) {
      w.template.required_consents = required; expect(await loadR1PublicUsableTemplate(w.client)).toBeNull();
    }
    w.db.tables.interview_round_consent_templates.length = 0; expect(await loadR1PublicUsableTemplate(w.client)).toBeNull();
    w.db.failNext('interview_round_consent_templates'); await expect(loadR1PublicUsableTemplate(w.client)).rejects.toThrow(/^r1_meet_db_error$/);
  });
});
