import { describe, expect, it } from 'vitest';
import { runR1MeetCalendarSync, cancelR1MeetPublicCalendarEvent } from '../lib/r1/meet/calendar-sync.js';
import { runR1MeetPublicMaintenance } from '../lib/r1/meet/maintenance.js';
import { drainR1Meet } from '../lib/r1/meet/drain.js';
import { GoogleError } from '../integrations/google/errors.js';
import { r1MeetManageTokenDigest } from '../lib/r1/meet/public/manage-token.js';
import { BRIDGE_SOURCE } from './support/r1-meet-harness.js';
import { createR1MeetCalendarWorld, type SeededPublicBooking } from './support/r1-meet-calendar-world.js';

const MINUTE = 60_000;
const OPTIONS = { limit: 2, untouchedForMs: null, force: false, budgetMs: 40_000 };
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe('S05 adversarial regressions', () => {
  it('Google If-Match fences a paused sender after its lease expires and another worker completes', async () => {
    const w = createR1MeetCalendarWorld();
    const b = await w.seed();
    await w.run('invite', b.bookingId);
    const row = w.h.db.tables.r1_meet_bookings.find((r) => r.id === b.bookingId)!;
    const move = (n: number) => Object.assign(row, {
      start_at: new Date(Date.parse(b.startAt) + n * 86400000).toISOString(),
      end_at: new Date(Date.parse(b.endAt) + n * 86400000).toISOString(), move_count: n,
    });
    move(1);
    const reached = gate(), resume = gate();
    const google = w.calendar.google()!;
    const first = runR1MeetCalendarSync({ ...w.deps, calendar: { ...w.calendar,
      google: () => ({ ...google, calendar: {
        getEvent: google.calendar.getEvent.bind(google.calendar),
        deleteEvent: google.calendar.deleteEvent.bind(google.calendar),
        patchEvent: async (...args) => { reached.release(); await resume.promise; return google.calendar.patchEvent(...args); },
      } }),
    } }, { kind: 'calendar_sync', op: 'move', bookingId: b.bookingId }, w.h.meta());
    await reached.promise;
    w.h.advance(121000); move(2);
    expect(await w.run('move', b.bookingId)).toMatchObject({ code: 'moved' });
    resume.release();
    expect(await first).toMatchObject({ outcome: 'defer', code: 'calendar_stale' });
    const event = await google.calendar.getEvent(b.eventId);
    expect(Date.parse(event!.startAt!)).toBe(Date.parse(row.start_at as string));
    expect(r1MeetManageTokenDigest(event!.manageToken!, BRIDGE_SOURCE)).toBe(row.manage_token_digest);
    expect(row.calendar_sync_owner).toBeNull(); // an expired owner cannot release its successor's lease
  });

  it('a matching slot with a mismatched manage digest is repaired instead of acknowledged', async () => {
    const w = createR1MeetCalendarWorld();
    const b = await w.seed(); await w.run('invite', b.bookingId);
    w.h.db.tables.r1_meet_bookings.find((r) => r.id === b.bookingId)!.manage_token_digest = 'a'.repeat(64);
    expect(await w.run('move', b.bookingId)).toMatchObject({ code: 'moved' });
    const e = await w.google.calendar.getEvent(b.eventId);
    expect(r1MeetManageTokenDigest(e!.manageToken!, BRIDGE_SOURCE)).toBe(w.h.db.booking(b.bookingId)!.manage_token_digest);
  });
  it('overlapping workers cannot acknowledge a stale move or leave a spent manage link', async () => {
    const w = createR1MeetCalendarWorld();
    const b = await w.seed();
    await w.run('invite', b.bookingId);
    const row = w.h.db.tables.r1_meet_bookings.find((r) => r.id === b.bookingId)!;
    const move = (n: number) => Object.assign(row, {
      start_at: new Date(Date.parse(b.startAt) + n * 86400000).toISOString(),
      end_at: new Date(Date.parse(b.endAt) + n * 86400000).toISOString(), move_count: n,
    });
    move(1);
    const reached = gate(), resume = gate();
    const google = w.calendar.google()!;
    const first = runR1MeetCalendarSync({ ...w.deps, calendar: { ...w.calendar,
      google: () => ({ ...google, calendar: {
        patchEvent: google.calendar.patchEvent.bind(google.calendar),
        deleteEvent: google.calendar.deleteEvent.bind(google.calendar),
        getEvent: async (id) => { const e = await google.calendar.getEvent(id); reached.release(); await resume.promise; return e; },
      } }),
    } }, { kind: 'calendar_sync', op: 'move', bookingId: b.bookingId }, w.h.meta());
    await reached.promise;
    move(2);
    const second = await w.run('move', b.bookingId);
    resume.release();
    const older = await first;
    // At least one worker must retry; independent job leases cannot make both stale sends successful.
    expect([older, second].some((r) => r.outcome === 'defer')).toBe(true);
    await w.run('move', b.bookingId);
    const fields = w.fake.events.get(b.eventId)!.fields;
    expect(Date.parse((fields.start as { dateTime: string }).dateTime)).toBe(Date.parse(row.start_at as string));
    const token = /#m=([A-Za-z0-9_-]+)/.exec(fields.description as string)![1]!;
    expect(r1MeetManageTokenDigest(token, BRIDGE_SOURCE)).toBe(row.manage_token_digest);
  });

  it('deadline reconciliation preserves a delivered invite after the state write failed', async () => {
    const w = createR1MeetCalendarWorld();
    const b = await w.seed({ startAt: new Date(w.h.now() + 16 * MINUTE).toISOString() });
    w.h.db.failNext('r1_meet_public_set_calendar_state');
    await expect(w.run('invite', b.bookingId)).rejects.toThrow();
    w.h.advance(MINUTE + 1);
    const report = await runR1MeetPublicMaintenance(w.deps, 1);
    expect(report.counts.undeliverable).toBe(0);
    expect(w.h.db.booking(b.bookingId)).toMatchObject({ status: 'pending', calendar_state: 'invited' });
  });

  it('deadline Google read failure leaves the booking live for retry', async () => {
    const w = createR1MeetCalendarWorld();
    const b = await w.seed({ startAt: new Date(w.h.now() + 15 * MINUTE).toISOString() });
    w.interceptGoogle('calendar.get', { status: 503 });
    expect((await runR1MeetPublicMaintenance(w.deps, 1)).failed).toContain('undeliverable');
    expect(w.h.db.booking(b.bookingId)!.status).toBe('pending');
  });

  it('deadline failure is fenced against a slot changed during the Google read', async () => {
    const w = createR1MeetCalendarWorld();
    const b = await w.seed({ startAt: new Date(w.h.now() + 15 * MINUTE).toISOString() });
    w.afterGoogle = (call) => {
      if (call === 'calendar.get') Object.assign(w.h.db.tables.r1_meet_bookings.find((r) => r.id === b.bookingId)!, {
        start_at: new Date(w.h.now() + 1440 * MINUTE).toISOString(),
        end_at: new Date(w.h.now() + 1485 * MINUTE).toISOString(), move_count: 1,
      });
    };
    expect((await runR1MeetPublicMaintenance(w.deps, 1)).failed).toContain('undeliverable');
    expect(w.h.db.booking(b.bookingId)!.status).toBe('pending');
    expect(w.h.db.jobs('calendar_sync')).toEqual([]);
  });

  it('drain honors quota holds and advances past a failed full page to a healthy later row', async () => {
    const w = createR1MeetCalendarWorld();
    const rows: SeededPublicBooking[] = [];
    for (let i = 0; i < 3; i++) rows.push(await w.seed({ status: 'drained', reason: 'flag_off' }));
    w.h.advance(11 * MINUTE);
    const google = w.calendar.google()!;
    let attempts = 0;
    const deps = { ...w.deps, calendar: { ...w.calendar, google: () => ({ ...google, calendar: {
      ...google.calendar,
      deleteEvent: async (id: string, updates: 'all' | 'none') => {
        attempts++;
        if (id !== rows[2]!.eventId) throw new GoogleError('quota', { operation: 'calendar.delete', httpStatus: 429, retryAfterMs: 300000 });
        return google.calendar.deleteEvent(id, updates);
      },
    } }) } };
    const first = await drainR1Meet(deps, OPTIONS);
    expect(first.more).toBe(false);
    const before = attempts;
    const listReads = w.h.db.calls.filter((c) => c.kind === 'from' && c.name === 'r1_meet_bookings').length;
    for (let i = 0; i < 4; i++) { w.h.advance(MINUTE); await drainR1Meet(deps, OPTIONS); }
    expect(attempts).toBe(before);
    // Only the original drain/owed-release reads repeat; the calendar page is held too.
    expect(w.h.db.calls.filter((c) => c.kind === 'from' && c.name === 'r1_meet_bookings')).toHaveLength(listReads + 8);
    for (let i = 0; i < 4 && w.h.db.booking(rows[2]!.bookingId)!.calendar_state !== 'cancelled'; i++) {
      w.h.advance(5 * MINUTE); await drainR1Meet(deps, OPTIONS);
    }
    expect(w.h.db.booking(rows[2]!.bookingId)!.calendar_state).toBe('cancelled');
  });

  it('drain auth failures hold calendar work for an hour even through five-second operator repeats', async () => {
    const w = createR1MeetCalendarWorld();
    await w.seed({ status: 'drained', reason: 'flag_off' });
    w.h.advance(11 * MINUTE);
    const google = w.calendar.google()!;
    let attempts = 0;
    const deps = { ...w.deps, calendar: { ...w.calendar, google: () => ({ ...google, calendar: {
      ...google.calendar, deleteEvent: async () => {
        attempts++; throw new GoogleError('auth_revoked', { operation: 'token.refresh' });
      },
    } }) } };
    for (let i = 0; i < 12; i++) {
      expect((await drainR1Meet(deps, { ...OPTIONS, limit: 1 })).more).toBe(false);
      w.h.advance(5000);
    }
    expect(attempts).toBe(1);
    w.h.advance(60 * MINUTE);
    await drainR1Meet(deps, { ...OPTIONS, limit: 1 }); // wraps the cursor without another vendor read
    await drainR1Meet(deps, { ...OPTIONS, limit: 1 });
    expect(attempts).toBe(2);
  });

  it('cancel reads the clock after a database read that crosses the slot start', async () => {
    const w = createR1MeetCalendarWorld();
    const b = await w.seed({ status: 'cancelled', reason: 'candidate_cancelled', startAt: new Date(w.h.now() + 1000).toISOString() });
    const calendar = { ...w.calendar, store: { ...w.calendar.store, getBooking: async (id: string) => {
      const booking = await w.calendar.store.getBooking(id); w.h.advance(2000); return booking;
    } } };
    expect(await runR1MeetCalendarSync({ ...w.deps, calendar }, { kind: 'calendar_sync', op: 'cancel', bookingId: b.bookingId }, w.h.meta())).toMatchObject({ code: 'after_start' });
    expect(w.writes()).toEqual([]);
  });

  it('inline drain cancellation also reads the clock after crossing the slot start', async () => {
    const w = createR1MeetCalendarWorld();
    const b = await w.seed({ status: 'drained', reason: 'flag_off', startAt: new Date(w.h.now() + 1000).toISOString() });
    const calendar = { ...w.calendar, store: { ...w.calendar.store, getBooking: async (id: string) => {
      const booking = await w.calendar.store.getBooking(id); w.h.advance(2000); return booking;
    } } };
    expect(await cancelR1MeetPublicCalendarEvent(calendar, w.calendar.google()!, b.bookingId, w.h.now)).toBe('after_start');
    expect(w.writes()).toEqual([]);
  });
});
