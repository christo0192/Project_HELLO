/**
 * The two reads of the dial pace (2026-12-26), against a fake table store that
 * really applies the filters, order and limit it is given:
 *   `listDueCallbacks`  due `scheduled` engagements, through `readDueBatch`;
 *   `lastDialStart`     the start of the newest real outbound dial.
 *
 * And the runtime around them: what a pass with held rows logs, what the
 * starvation alarm sees, and that the setting at 0 builds and reads nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPhoneRuntimeReader, type PhoneRuntimeReader } from '../lib/phone-runtime/read.js';
import { PHONE_DIAL_CLOCK_KINDS, PHONE_PACED_KINDS, isPacedKind } from '../lib/phone-runtime/dial-pace.js';
import { PHONE_ATTEMPT_KINDS } from '../lib/phone-screening/index.js';
import { loadPhoneScreeningConfig, type PhoneScreeningConfig, type PhoneStores } from '../lib/phone-screening/index.js';
import { createPhoneRuntime, type PhoneRuntimeHandle } from '../lib/phone-runtime/runtime.js';
import { clearPhoneRuntimeRegistration } from '../lib/phone-runtime/health.js';
import type { PhoneRuntimeConfig } from '../lib/phone-runtime/config.js';
import type { Queue } from '../lib/queue/index.js';

const NOW = '2026-09-01T06:00:00.000Z';
const at = (offsetSeconds: number): string =>
  new Date(Date.parse(NOW) + offsetSeconds * 1_000).toISOString();

type Rec = Record<string, unknown>;

/** Applies eq / in / lte / is / not-is-null / neq, order and limit, like PostgREST. */
function store(tables: Record<string, Rec[] | 'fails'>) {
  const reads: Array<{ table: string; columns: string; orders: string[] }> = [];
  const get = (row: Rec, path: string): unknown =>
    path.split('.').reduce<unknown>((v, k) => (v as Rec | null)?.[k], row);
  const client = {
    from(table: string) {
      return {
        select(columns: string) {
          const read = { table, columns, orders: [] as string[] };
          reads.push(read);
          const content = tables[table];
          let rows = content === 'fails' ? [] : [...(content ?? [])];
          const keep = (test: (row: Rec) => boolean) => { rows = rows.filter(test); return builder; };
          const builder = {
            eq: (c: string, v: unknown) => keep((r) => get(r, c) === v),
            neq: (c: string, v: unknown) => keep((r) => get(r, c) !== v),
            in: (c: string, v: unknown[]) => keep((r) => v.includes(get(r, c))),
            lte: (c: string, v: string) => keep((r) => typeof get(r, c) === 'string' && (get(r, c) as string) <= v),
            is: (c: string, v: unknown) => keep((r) => (get(r, c) ?? null) === v),
            not: (c: string, _op: 'is', v: unknown) => keep((r) => (get(r, c) ?? null) !== v),
            // The ordinary due clock; every row here is due by it.
            or: () => builder,
            order(c: string, o: { ascending: boolean }) {
              read.orders.push(c);
              rows.sort((a, b) => String(get(a, c)).localeCompare(String(get(b, c))) * (o.ascending ? 1 : -1));
              return builder;
            },
            limit(n: number) {
              return Promise.resolve(content === 'fails'
                ? { data: null, error: { message: 'secret detail' } }
                : { data: rows.slice(0, n), error: null });
            },
          };
          return builder;
        },
      };
    },
  };
  return { client: client as unknown as SupabaseClient, reads };
}

const engagement = (id: string, over: Rec = {}): Rec => ({
  id, state: 'scheduled', candidate_id: `c-${id}`, role_id: null, session_id: null,
  next_eligible_at: null, no_answer_attempts: 0, updated_at: at(-1_000), terminal_at: null, inbound_only: false,
  ashby_application_links: { intake_type: 'form' }, ...over,
});
const appointment = (id: string, startsIn: number, status = 'scheduled'): Rec =>
  ({ engagement_id: id, starts_at: at(startsIn), status });
const input = { nowIso: NOW, limit: 50, reconnectBackoffSeconds: 120 };

describe('listDueCallbacks', () => {
  it('returns started call-backs only, the earliest booked first', async () => {
    const s = store({
      phone_appointments: [
        appointment('late', -60), appointment('early', -600), appointment('future', 3_600),
        appointment('confirmed', -300, 'confirmed'), appointment('cancelled', -900, 'cancelled'),
        appointment('dialling', -30), appointment('closed', -30), appointment('calls-in-only', -700),
      ],
      phone_engagements: [
        engagement('late', { updated_at: at(-9_000) }), engagement('early'), engagement('future'),
        engagement('confirmed'), engagement('cancelled'),
        engagement('dialling', { state: 'dialing' }), engagement('closed', { terminal_at: at(-5) }),
        // 0256: a cycle an inbound call opened is never dialled, booked or not.
        engagement('calls-in-only', { inbound_only: true }),
      ],
    });
    const rows = await createPhoneRuntimeReader(s.client).listDueCallbacks!(input);
    expect(rows.map((r) => r.engagementId)).toEqual(['early', 'confirmed', 'late']);
  });

  it('call-backs booked for later never take the places of due ones', async () => {
    const later = Array.from({ length: 80 }, (_, i) => `f${i}`);
    const s = store({
      phone_appointments: [...later.map((id) => appointment(id, 3_600)), appointment('due', -1)],
      phone_engagements: [...later.map((id) => engagement(id, { updated_at: at(-9_999) })), engagement('due')],
    });
    const rows = await createPhoneRuntimeReader(s.client).listDueCallbacks!({ ...input, limit: 3 });
    expect(rows.map((r) => r.engagementId)).toEqual(['due']);
  });

  it('nobody due: one small read, and the engagements are not read at all', async () => {
    const s = store({ phone_appointments: [appointment('future', 60)], phone_engagements: [engagement('future')] });
    expect(await createPhoneRuntimeReader(s.client).listDueCallbacks!(input)).toEqual([]);
    expect(s.reads.map((r) => r.table)).toEqual(['phone_appointments']);
  });

  it('goes through the shared due batch: same columns and order, the hold and the test gate apply', async () => {
    const s = store({
      phone_appointments: [appointment('a', -60), appointment('held', -60)],
      phone_engagements: [engagement('a'), engagement('held', { ashby_application_links: { intake_type: 'phone_parsing' } })],
    });
    const reader = createPhoneRuntimeReader(s.client);
    expect((await reader.listDueCallbacks!(input)).map((r) => r.engagementId)).toEqual(['a', 'held']);
    expect((await reader.listDueCallbacks!({ ...input, excludePhoneParsing: true })).map((r) => r.engagementId)).toEqual(['a']);
    expect((await reader.listDueCallbacks!({ ...input, onlyEngagementId: 'held' })).map((r) => r.engagementId)).toEqual(['held']);
    const before = s.reads.length;
    await reader.listDueEngagements(input);
    const main = s.reads.at(-1)!;
    expect(s.reads.length).toBeGreaterThan(before);
    expect(s.reads[1]).toEqual(main);
  });

  it('either read failing is a bare code', async () => {
    const broken: Array<Record<string, Rec[] | 'fails'>> = [
      { phone_appointments: 'fails' },
      { phone_appointments: [appointment('a', -1)], phone_engagements: 'fails' },
    ];
    for (const tables of broken) {
      await expect(createPhoneRuntimeReader(store(tables).client).listDueCallbacks!(input))
        .rejects.toThrow(/^phone_runtime_due_read_error$/);
    }
  });
});

describe('lastDialStart', () => {
  const attempt = (kind: string, admitted: number, stamped = true): Rec =>
    ({ kind, admitted_at: at(admitted), dial_started_at: stamped ? at(admitted + 21) : null });
  const last = (rows: Rec[] | 'fails') =>
    createPhoneRuntimeReader(store({ phone_call_attempts: rows }).client).lastDialStart!();

  it('is the admission time of the newest attempt that was really dialled, of every outbound kind', async () => {
    expect([...PHONE_DIAL_CLOCK_KINDS].sort()).toEqual(PHONE_ATTEMPT_KINDS.filter((k) => k !== 'inbound').sort());
    for (const kind of PHONE_DIAL_CLOCK_KINDS) {
      expect(await last([attempt('initial', -500), attempt(kind, -90)]), kind).toBe(at(-90));
    }
    expect(await last([])).toBeNull();
  });

  it('a put-back (no dial stamp) does not count', async () => {
    expect(await last([attempt('initial', -5, false), attempt('initial', -300)])).toBe(at(-300));
  });

  it('a kind that is not on the outbound list never starts or restarts the gap', async () => {
    expect(await last([attempt('inbound', -5), attempt('something_new', -3), attempt('initial', -300)])).toBe(at(-300));
    expect(await last([attempt('inbound', -5)])).toBeNull();
    expect(isPacedKind('inbound')).toBe(false);
  });

  it('a failed or unreadable answer is an error, never "nobody was called"', async () => {
    await expect(last('fails')).rejects.toThrow(/^phone_runtime_last_dial_read_error$/);
    await expect(last([{ kind: 'initial', admitted_at: null, dial_started_at: at(-1) }]))
      .rejects.toThrow(/^phone_runtime_last_dial_read_error$/);
  });

  it('both kind lists are spelled in the real vocabulary, and only two kinds wait', () => {
    for (const kind of [...PHONE_DIAL_CLOCK_KINDS, ...PHONE_PACED_KINDS]) expect(PHONE_ATTEMPT_KINDS).toContain(kind);
    expect(PHONE_ATTEMPT_KINDS.filter((k) => isPacedKind(k))).toEqual(['initial', 'no_answer_retry']);
  });
});

// ── The runtime ──────────────────────────────────────────────────────────

describe('the runtime with the gap', () => {
  const live: PhoneRuntimeHandle[] = [];
  let lines: Rec[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW)); // 11:30 IST
    lines = [];
    const take = (c: unknown): void => { try { lines.push(JSON.parse(String(c)) as Rec); } catch { /* not a line */ } };
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { take(c); return true; }) as never);
    for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(take as never);
  });
  afterEach(async () => {
    clearPhoneRuntimeRegistration();
    while (live.length > 0) await live.pop()!.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function build(opts: { gap?: number; lastDial?: () => Promise<string | null> }) {
    let clockReads = 0;
    const config: PhoneScreeningConfig = {
      ...loadPhoneScreeningConfig({} as NodeJS.ProcessEnv),
      screeningEnabled: true, runtimeEnabled: true, dialMode: 'synthetic',
    };
    const runtimeConfig: PhoneRuntimeConfig = {
      dueMs: 1_000, reclaimMs: 600_000, reconcileMs: 900_000, expireMs: 900_000,
      dueLimit: 3, reclaimLimit: 25, jobLeaseSeconds: 60, partialFinalizeGraceSec: 180,
    };
    const reader = {
      async listDueEngagements() {
        return [{
          engagementId: 'e1', state: 'eligible', candidateId: 'c1', roleId: null,
          // A bound session that is gone: `no_session` whenever the row is not held.
          sessionId: 's1', nextEligibleAt: null, noAnswerAttempts: 0, updatedAt: null,
        }];
      },
      async lastDialStart() { clockReads += 1; return (opts.lastDial ?? (async () => new Date().toISOString()))(); },
      async listDialableNumbers() { return new Map([['c1', { digest: 'd' }]]); },
      async readSessionForReuse() { return null; },
      async findReusableSession() { return null; },
      async engagementOwningSession() { return null; },
      consent: { async latestConsentRecord() { return null; }, async activeConsentTemplate() { return null; } },
    } as unknown as PhoneRuntimeReader;
    const handle = createPhoneRuntime({
      config, runtimeConfig, reader,
      client: { from: () => ({ insert: async () => ({ error: null }) }) } as never,
      queue: { async enqueue() { return { id: 'j' }; }, async claim() { return null; } } as unknown as Queue,
      stores: {
        async backlog() { return { status: 'ok', admission: { controlPresent: true, halted: false, haltReason: null } }; },
        async claimSweep() { return { status: 'held_by_other' }; },
        async reclaimAttemptLeases() { return { status: 'ok', reclaimed: 0 }; },
        async expireAppointments() { return { status: 'ok', expired: 0 }; },
      } as unknown as PhoneStores,
      owner: 'phone-pace-test', scheduler: { random: () => 0.5 },
      ...(opts.gap === undefined ? {} : { dialMinGapSec: opts.gap }),
    })!;
    live.push(handle);
    return { handle, clockReads: () => clockReads };
  }
  const types = (prefix: string): unknown[] =>
    lines.map((l) => l.error_type).filter((t) => String(t).startsWith(prefix));

  it('a pass that only held rows writes ONE line, with counts and nothing else', async () => {
    const { handle } = build({ gap: 60 });
    handle.scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const runs = types('phone_due_held').length;
    expect(runs).toBeGreaterThan(0);
    expect(types('phone_due')).toEqual(Array(runs).fill('phone_due_held'));
    expect(lines.find((l) => l.error_type === 'phone_due_held')!.error_category).toBe('gap.60:held.1:of0:di0');
    expect(lines.find((l) => l.error_type === 'phone_dial_gap')!.error_category).toBe('gap.60');
    expect(JSON.stringify(lines)).not.toMatch(/"(e1|c1|s1)"/);
    expect(handle.snapshot().lastDue?.skipped).toEqual({ dial_gap_held: 1 });
  });

  it('held passes neither start nor end a starvation episode', async () => {
    let held = false;
    const { handle } = build({ gap: 60, lastDial: async () => (held ? new Date().toISOString() : null) });
    handle.scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(handle.snapshot().dueStarvation?.starving).toBe(true);
    held = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(handle.snapshot().lastDue?.skipped).toEqual({ dial_gap_held: 1 });
    expect(handle.snapshot().dueStarvation?.starving).toBe(true);
  });

  it('a failed clock read is warned about once a minute, with a fixed code', async () => {
    const { handle, clockReads } = build({ gap: 60, lastDial: async () => { throw new Error('secret detail'); } });
    handle.scheduler.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(clockReads()).toBeGreaterThan(5);
    expect(types('phone_dial_gap_read_failed')).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain('secret detail');
  });

  it('the setting at 0, the default: no clock read, no hold, no new line', async () => {
    const { handle, clockReads } = build({});
    handle.scheduler.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(clockReads()).toBe(0);
    expect(handle.snapshot().lastDue?.skipped).toEqual({ no_session: 1 });
    expect([...types('phone_due_held'), ...types('phone_dial_gap')]).toEqual([]);
  });
});
