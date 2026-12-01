import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { supabase } from '../lib/supabase.js';
import { createR1MeetPublicStore, r1PublicCapacityGridInput, R1_PUBLIC_INVALID_FIELDS,
  R1_PUBLIC_PRECHECK_CODES, R1_PUBLIC_CREATE_CODES, R1_PUBLIC_MOVE_CODES, R1_PUBLIC_CANCEL_CODES,
  R1_PUBLIC_RECONSENT_CODES, R1_PUBLIC_REPLAY_COLUMNS } from '../lib/r1/meet/public/store.js';
import { callR1PublicImportRpc } from '../lib/r1/meet/public/import-store.js';
import { createR1MeetPublicBookingWorld } from './support/r1-meet-public-booking-world.js';

const sql = readFileSync(new URL('../../../supabase/migrations/0143_r1_meet_public_bookings.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const errorCode = 'r1_meet_db_error';
/** Top-level SQL arguments, respecting nested calls and quoted strings (no vendor parser/fake). */
function sqlArgs(text: string): string[] {
  let depth = 0, quoted = false, start = 0;
  const parts: string[] = [];
  for (let n = 0; n < text.length; n++) {
    const ch = text[n];
    if (ch === "'") { if (quoted && text[n + 1] === "'") { n++; continue; } quoted = !quoted; }
    if (quoted) continue;
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if ((ch === ',' && depth === 0) || depth === -1) { parts.push(text.slice(start, n).trim()); start = n + 1; }
    if (depth === -1) return parts;
  }
  throw new Error('sql_fixture_unbalanced');
}
function setup() {
  const w = createR1MeetPublicBookingWorld(), i = w.createInput();
  const slot = { start_at: i.startAt, end_at: i.endAt };
  const capacity = { status: 'ok', enabled: true, paused: false, admits: true, effective_concurrency: 2,
    intervals: [slot], day_counts: [{ ist_date: '2030-01-01', total: 1, public: 1 }] };
  const cases = [
    { key: 'capacity', rpc: 'r1_meet_public_capacity', call: () => w.store.capacity({ from: i.nowIso, to: i.endAt, nowIso: i.nowIso }), valid: [capacity], codes: [] },
    { key: 'precheck', rpc: 'r1_meet_public_precheck', call: () => w.store.precheck({ candidateId: i.candidateId, applicationId: i.applicationId, nowIso: i.nowIso }), valid: [{ status: 'eligible' }], codes: R1_PUBLIC_PRECHECK_CODES },
    { key: 'create', rpc: 'r1_meet_create_round_from_public', call: () => w.store.create(i), valid: [
      { status: 'booked', result: 'created', booking_id: i.bookingId, round_id: w.personId, candidate_id: i.candidateId, ...slot, version: 0, key_attempt: 0, round_expires_at: new Date(Date.parse(i.endAt) + 7200000).toISOString() },
      { status: 'booked', result: 'relinked', booking_id: i.bookingId, round_id: w.personId, candidate_id: i.candidateId, ...slot, version: 50, key_attempt: 20, round_expires_at: new Date(Date.parse(i.endAt) + 7200000).toISOString() },
      { status: 'replayed', booking_id: i.bookingId, ...slot },
    ], codes: R1_PUBLIC_CREATE_CODES },
    { key: 'manageRead', rpc: 'r1_meet_public_manage_read', call: () => w.store.manageRead({ digest: 'a'.repeat(64), cutoffSec: 1800, maxMoves: 3, nowIso: i.nowIso }), valid: [
      { status: 'not_found' }, ...['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'].map((booking_status) => ({ status: 'ok', booking_id: i.bookingId,
        booking_status, version: 0, has_bot: false, ...slot, can_move: false, can_cancel: true, moves_left: 0, consent_current: true })),
    ], codes: [] },
    { key: 'move', rpc: 'r1_meet_public_move_booking', call: () => w.store.move({ ...i, digest: 'a'.repeat(64), expectedVersion: 0, maxMoves: 3, cutoffSec: 1800 }), valid: [
      { status: 'moved', booking_id: i.bookingId, ...slot, version: 1, key_attempt: 0, move_count: 1 },
    ], codes: R1_PUBLIC_MOVE_CODES },
    { key: 'cancel', rpc: 'r1_meet_public_cancel_booking', call: () => w.store.cancel({ digest: 'a'.repeat(64), withdrawConsent: false, cutoffSec: 1800, nowIso: i.nowIso }), valid: [
      { status: 'cancelled', booking_id: i.bookingId }, { status: 'already_cancelled' },
    ], codes: R1_PUBLIC_CANCEL_CODES },
    { key: 'reconsent', rpc: 'r1_meet_public_reconsent', call: () => w.store.reconsent({ digest: 'a'.repeat(64), consent: i.consent, nowIso: i.nowIso }), valid: [{ status: 'ok' }], codes: R1_PUBLIC_RECONSENT_CODES },
    { key: 'throttleHit', rpc: 'r1_meet_public_throttle_hit', call: () => w.store.throttleHit({ keys: ['a'.repeat(64), 'b'.repeat(64)], limits: [20, 5], windowSec: 3600, nowIso: i.nowIso }), valid: [
      { status: 'ok', over: [] }, { status: 'ok', over: [0, 1] },
    ], codes: [] },
  ] as const;
  return { w, i, slot, capacity, cases };
}
type Key = keyof typeof R1_PUBLIC_INVALID_FIELDS;
const keys = Object.keys(R1_PUBLIC_INVALID_FIELDS) as Key[];
describe('0143 strict service-role wrappers', () => {
  for (const key of keys) {
    it(`${key}: every valid answer, refusal and invalid field is closed/frozen`, async () => {
      const { w, cases } = setup(), c = cases.find((item) => item.key === key)!;
      const answers = [...c.valid, ...c.codes.map((code) => ({ status: 'refused', code })),
        ...R1_PUBLIC_INVALID_FIELDS[key].map((field) => ({ status: 'invalid_request', field }))];
      for (const raw of answers) {
        w.scriptRpc(c.rpc, { data: raw, error: null });
        const value = await c.call();
        expect(value).toEqual(raw); expect(Object.isFrozen(value)).toBe(true);
        for (const field of Object.keys(raw)) {
          const missing: Record<string, unknown> = { ...raw }; delete missing[field];
          w.scriptRpc(c.rpc, { data: missing, error: null }); await expect(c.call()).rejects.toThrow(errorCode);
        }
        w.scriptRpc(c.rpc, { data: { ...raw, reflected: w.typed.email }, error: null });
        await expect(c.call()).rejects.toThrow(errorCode);
      }
    });
    it(`${key}: malformed answers and transport/driver failures drop all text`, async () => {
      const { w, cases } = setup(), c = cases.find((item) => item.key === key)!;
      for (const data of [null, undefined, [], [c.valid[0]], true, 'ok', 0, { status: 'other' }, { status: 'refused', code: 'other' }, { status: 'invalid_request', field: 'other' }]) {
        w.scriptRpc(c.rpc, { data, error: null }); await expect(c.call()).rejects.toThrow(/^r1_meet_db_error$/);
      }
      for (const data of c.valid) {
        for (const [field, value] of Object.entries(data)) {
          if (field === 'status') continue;
          const mutations: unknown[] = typeof value === 'boolean' ? ['true', 1, null] : typeof value === 'number' ? [-1, 0.5, NaN, Infinity, '1', 2147483648]
            : field.endsWith('_id') ? [null, '', 'not-a-uuid'] : field.endsWith('_at') ? [null, '2030-01-01T12:00:00', 'garbage'] : [null, 'wrong'];
          for (const v of mutations) {
            w.scriptRpc(c.rpc, { data: { ...data, [field]: v }, error: null }); await expect(c.call()).rejects.toThrow(errorCode);
          }
        }
      }
      w.scriptRpc(c.rpc, new Error(w.typed.email)); await expect(c.call()).rejects.toThrow(/^r1_meet_db_error$/);
      w.scriptRpc(c.rpc, { data: c.valid[0], error: { code: 'vendor', message: w.typed.phone } });
      await expect(c.call()).rejects.toThrow(/^r1_meet_db_error$/);
    });
    it(`${key}: actual argument names and invalid fields match the SQL function`, async () => {
      const { w, i, cases } = setup(), c = cases.find((item) => item.key === key)!;
      const block = sql.split(`create or replace function screening_v2.${c.rpc}(`)[1]!.split('$$;')[0]!;
      const signature = block.split(')\nreturns')[0]!;
      const params = [...signature.matchAll(/\b(p_[a-z_]+)\s+(?:uuid|text|timestamptz|integer|boolean|jsonb)/g)].map((m) => m[1]);
      w.scriptRpc(c.rpc, { data: c.valid[0], error: null }); await c.call();
      const args = w.db.calls.at(-1)!.args!;
      expect(Object.keys(args).sort()).toEqual(params.sort());
      expect(args.p_now).toBe(i.nowIso);
      const fields = [...block.matchAll(/'status', 'invalid_request', 'field', '([a-z_]+)'/g)].map((m) => m[1]);
      expect([...new Set(fields)]).toEqual(R1_PUBLIC_INVALID_FIELDS[key]);
      const constructions = [...block.matchAll(/return jsonb_build_object\(/g)].map((match) => sqlArgs(block.slice(match.index! + match[0].length)));
      for (const answer of c.valid) {
        const sqlAnswer = constructions.find((args) => args[0] === "'status'" && args[1] === `'${answer.status}'`)!;
        expect(sqlAnswer, `${c.rpc}:${answer.status}`).toBeDefined();
        expect(sqlAnswer.filter((_, index) => index % 2 === 0).map((s) => s.replace(/^'|'$/g, '')).sort()).toEqual(Object.keys(answer).sort());
      }
    });
  }
  it('pins every refusal to SQL, including precheck helper and reschedule backstops', () => {
    for (const code of R1_PUBLIC_CREATE_CODES) expect(sql).toContain(`'${code}'`);
    for (const code of R1_PUBLIC_MOVE_CODES) expect(sql).toContain(`'${code}'`);
    const start = sql.indexOf('create or replace function screening_v2.r1_meet_public_refusal(');
    expect(start).toBeGreaterThan(-1);
    const block = sql.slice(start, sql.indexOf('$$;', start));
    expect([...new Set([...block.matchAll(/return '([a-z0-9_]+)'/g)].map((m) => m[1]))]).toEqual(R1_PUBLIC_PRECHECK_CODES);
  });
  it('audits create arguments: only selected IDs and consent proof, never spreads typed fields', async () => {
    const { w, i } = setup();
    const applicationId = i.applicationId.toUpperCase();
    const contaminated = { ...i, applicationId, ...w.typed, consent: { ...i.consent, email: w.typed.email } };
    w.scriptRpc('r1_meet_create_round_from_public', { data: { status: 'refused', code: 'application_unknown' }, error: null });
    await w.store.create(contaminated);
    const args = w.db.calls.at(-1)!.args;
    expect(args!.p_ashby_application_id).toBe(applicationId);
    for (const marker of Object.values(w.typed)) expect(JSON.stringify(args)).not.toContain(marker);
    expect(Object.keys(args!.p_consent as object).sort()).toEqual(['consents', 'in_india', 'ip_prefix', 'template_version', 'user_agent']);
  });
  it('audits import arguments independently of permissive fake tables', async () => {
    const { w, i } = setup();
    w.scriptRpc('r1_meet_public_import_person_application', { data: { status: 'imported', candidate_id: i.candidateId, application_link_id: w.mappingId }, error: null });
    await callR1PublicImportRpc(w.client, { applicationId: i.applicationId, ashbyCandidateId: w.personId, ashbyCandidateIds: [w.personId],
      jobId: 'world-job', stageId: null, name: w.onFile.name, email: w.onFile.email, phoneE164: w.onFile.phone, nowIso: i.nowIso });
    const args = w.db.calls.at(-1)!.args;
    expect(args!.p_name).toBe(w.onFile.name);
    for (const marker of Object.values(w.typed)) expect(JSON.stringify(args)).not.toContain(marker);
  });
  it('rejects throttle indexes that are duplicate, unordered, out of range, fractional or strings', async () => {
    const { w, cases } = setup(), c = cases.find((item) => item.key === 'throttleHit')!;
    for (const over of [[0, 0], [1, 0], [2], [-1], [0.5], ['0'], [null]]) {
      w.scriptRpc(c.rpc, { data: { status: 'ok', over }, error: null }); await expect(c.call()).rejects.toThrow(errorCode);
    }
  });
  it('capacity maps snake_case only after validating dates, counts, booleans and intervals', async () => {
    const { w, i, capacity, cases } = setup(), c = cases[0];
    const rules = { slotMinutes: 45, stepMinutes: 30, firstStartMinuteIst: 540, lastStartMinuteIst: 1230,
      isoWeekdays: [1, 2, 3, 4, 5, 6, 7], closedDates: [], minNoticeMinutes: 60, horizonDays: 7, slotCapacity: 2, browserHeadroom: 0, publicDailyCap: 20 };
    const mapped = r1PublicCapacityGridInput(capacity as Awaited<ReturnType<typeof w.store.capacity>>, { nowMs: w.now(), rules, dailyBotCap: 20 });
    expect(mapped.intervals).toEqual([{ startAt: i.startAt, endAt: i.endAt }]);
    expect(mapped.dayCounts['2030-01-01']).toEqual({ total: 1, public: 1 });
    for (const patch of [{ day_counts: [{ ist_date: '2030-02-30', total: 0, public: 0 }] },
      { day_counts: [{ ist_date: '2030-01-01', total: 0, public: 1 }] }, { day_counts: [...capacity.day_counts, ...capacity.day_counts] },
      { effective_concurrency: 16 }, { intervals: [{ start_at: i.endAt, end_at: i.startAt }] },
      { intervals: [{ start_at: '2030-02-30T12:00:00Z', end_at: '2030-03-03T12:00:00Z' }] },
      { intervals: [{ ...capacity.intervals[0], id: i.bookingId }] }]) {
      w.scriptRpc(c.rpc, { data: { ...capacity, ...patch }, error: null }); await expect(c.call()).rejects.toThrow(errorCode);
      expect(() => r1PublicCapacityGridInput({ ...capacity, ...patch } as never, { nowMs: w.now(), rules, dailyBotCap: 20 })).toThrow(errorCode);
    }
  });
  it('replay/reconciliation are source-filtered narrow projections; private identity is retained internally', async () => {
    const { w, i } = setup(); await w.store.create(i);
    expect(R1_PUBLIC_REPLAY_COLUMNS).toBe('id, start_at, end_at');
    const expected = { booking_id: i.bookingId, start_at: i.startAt, end_at: i.endAt };
    expect(await w.store.replay(i.requestId)).toEqual(expected);
    expect(await w.store.reconcileBooking(i.bookingId)).toEqual(expected);
    expect(await w.store.replay(w.personId)).toBeNull();
    w.db.failNext('r1_meet_bookings'); await expect(w.store.replay(i.requestId)).rejects.toThrow(errorCode);
    const ashby = w.db.seedBooking({ status: 'blocked', reason: 'disabled' });
    expect(await w.store.reconcileBooking(ashby.id)).toBeNull();
    const fake = (data: unknown, error: unknown = null) => ({ from() { return { select() { return { eq() { return this; }, maybeSingle: async () => ({ data, error }) }; } }; } }) as unknown as typeof supabase;
    for (const raw of [undefined, [], {}, { id: i.bookingId, start_at: i.startAt, end_at: i.endAt, token: 'private' }]) {
      await expect(createR1MeetPublicStore(fake(raw)).replay(i.requestId)).rejects.toThrow(errorCode);
    }
  });
  it('world advances both clocks, captures side effects, scripts failures, and forbids unscripted network', async () => {
    const { w } = setup(); const trip = w.installNetworkTripwire();
    try {
      await w.sleep(1999); expect(w.monotonicNow()).toBe(1999); expect(w.sleeps).toEqual([1999]);
      expect(new Date(w.now()).toISOString()).toBe('2030-01-01T03:00:01.999Z');
      await expect(fetch('https://network.invalid')).rejects.toThrow('world_network_forbidden'); expect(trip.hits()).toBe(1);
      await w.ashby.candidateInfo(w.personId); expect(w.timeline.at(-1)).toBe('ashby:candidate.info');
      expect(w.ashbyCalls).toHaveLength(1);
      expect(await w.google.calendar.getEvent(w.personId.replace(/-/g, ''))).toBeNull();
      await expect(w.recall.getBot(w.personId)).rejects.toThrow('recall_not_found');
      expect(w.googleFake.calls.length).toBeGreaterThan(0);
      expect(w.recallFake.calls.length).toBeGreaterThan(0); expect(trip.hits()).toBe(1);
      w.log.error({ error_category: 'closed' }); await w.audit({ action: 'closed' });
      expect(w.logs).toHaveLength(1); expect(w.audits).toHaveLength(1);
    } finally { trip.restore(); }
  });
});
