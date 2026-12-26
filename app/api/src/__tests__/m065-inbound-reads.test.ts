/**
 * 0256: nothing that can lead to a dial reads a cycle opened by an inbound call, and an inbound attempt is
 * never counted as a dial.
 *
 *  - Structure: how many table reads and which RPCs the runtime has, and which SQL each due list calls. A NEW
 *    read of `phone_engagements` or a new due list fails here until somebody has looked at `inbound_only`.
 *  - Behaviour: the real legacy reader on a fake table, with an unused inbound-only cycle as the oldest row:
 *    after a failed `list_phone_due`, in mode `legacy`, and for the reconnect batch.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPhoneDuePass, type PhoneDueDeps } from '../lib/phone-runtime/due-loop.js';
import { createPhoneRuntimeReader } from '../lib/phone-runtime/read.js';
import { PHONE_DUE_MODES_DEFAULT, type PhoneDueModes } from '../lib/phone-runtime/config.js';
import type { DialableNumber } from '../integrations/livekit-phone-dial/dialable-number.js';
import type { PhoneStores } from '../lib/phone-screening/index.js';
import { createPhoneStores } from '../lib/phone-screening/stores.js';
import { isReachedDial } from '../lib/candidate-phone-progress.js';
import { reachedDial } from '../lib/hiku/pipeline-store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const runtimeDir = path.join(src, 'lib/phone-runtime');
const migrationsDir = path.resolve(here, '../../../supabase/migrations');
const read = (file: string): string => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const MARKER_FILTER = ".is('terminal_at', null).eq('inbound_only', false)";

describe('every reader that can lead to a dial', () => {
  it('the runtime reads phone_engagements in five places, no more', () => {
    const counts: Record<string, number> = {};
    for (const f of readdirSync(runtimeDir).filter((n) => n.endsWith('.ts'))) {
      const n = read(path.join(runtimeDir, f)).split("from('phone_engagements')").length - 1;
      if (n > 0) counts[f] = n;
    }
    // A new read: does it offer rows to the dialler? Then it needs the filter below.
    expect(counts).toEqual({ 'assessment-handler.ts': 1, 'read.ts': 4 });
  });

  it('the one table read that offers rows filters the marker, once, for both of its batches', () => {
    const file = read(path.join(runtimeDir, 'read.ts'));
    expect(file.split(MARKER_FILTER)).toHaveLength(2);
    const batch = file.slice(file.indexOf('async function readDueBatch('), file.indexOf('export function createPhoneRuntimeReader('));
    expect(batch).toContain(MARKER_FILTER);
    expect(batch.indexOf(MARKER_FILTER)).toBeLessThan(batch.indexOf('.limit(input.limit)'));
  });

  it('the due and urgent readers call exactly these functions', () => {
    const rpcs = (f: string): string[] =>
      [...read(path.join(runtimeDir, f)).matchAll(/\.rpc\(\s*'(\w+)'/g)].map((m) => m[1]!).sort();
    expect(rpcs('due-read.ts')).toEqual([
      'list_phone_call_now_due', 'list_phone_callback_due', 'list_phone_due', 'list_phone_wa_book_due',
      'list_phone_wa_tap_due', 'phone_due_gate', 'phone_due_stuck_sessions',
    ]);
    expect(rpcs('urgent-read.ts')).toEqual([]);
  });

  it('every SQL due list asks the row gate and the sibling gate, which carry the marker line', () => {
    const files = readdirSync(migrationsDir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    const bodies = new Map<string, string>();
    for (const f of files) {
      const sql = read(path.join(migrationsDir, f));
      for (const m of sql.matchAll(/^create or replace function screening_v2\.(list_phone_\w*due)\(/gm)) {
        bodies.set(m[1]!, sql.slice(m.index, sql.indexOf('\n$$;', m.index)));
      }
    }
    expect([...bodies.keys()].sort()).toEqual([
      'list_phone_call_now_due', 'list_phone_callback_due', 'list_phone_due', 'list_phone_wa_book_due', 'list_phone_wa_tap_due',
    ]);
    for (const [fn, body] of bodies) {
      expect(body, fn).toContain('phone_due_row_dialable(');
      expect(body, fn).toContain('phone_due_sibling_blocked(');
    }
  }, 60_000);

  it('only two calls admit an attempt, both in the phone stores', () => {
    const sites: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === '__tests__') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts')) {
          for (const m of read(p).matchAll(/\.rpc\(\s*'(admit_phone\w*)'/g)) {
            sites.push(`${path.relative(src, p).replace(/\\/g, '/')}:${m[1]}`);
          }
        }
      }
    };
    walk(src);
    expect(sites.sort()).toEqual([
      'lib/phone-screening/stores.ts:admit_phone_attempt',
      'lib/phone-screening/stores.ts:admit_phone_test_attempt',
    ]);
  }, 60_000);
});

// ── The pass, on the real legacy reader ───────────────────────────────────

const NOW = new Date('2026-09-01T06:00:00.000Z'); // 11:30 IST, inside the calling window.
const ago = (seconds: number): string => new Date(NOW.getTime() - seconds * 1_000).toISOString();

type TableRow = Record<string, unknown>;

/** `phone_engagements` with real filters: a filter method it does not know throws, so a changed read shows. */
function tableClient(rows: readonly TableRow[]): never {
  const query = (kept: readonly TableRow[]): Record<string, unknown> => ({
    select: () => query(kept),
    is: (c: string, v: unknown) => query(kept.filter((r) => (r[c] ?? null) === v)),
    eq: (c: string, v: unknown) => query(kept.filter((r) => r[c] === v)),
    in: (c: string, v: unknown[]) => query(kept.filter((r) => v.includes(r[c]))),
    lte: (c: string, v: string) => query(kept.filter((r) => String(r[c]) <= v)),
    or: () => query(kept.filter((r) => r.next_eligible_at === null || String(r.next_eligible_at) <= NOW.toISOString())),
    order: (c: string) => query([...kept].sort((a, b) => String(a[c]).localeCompare(String(b[c])))),
    limit: async (n: number) => ({ data: kept.slice(0, n), error: null }),
  });
  return {
    from: (table: string) => {
      if (table !== 'phone_engagements') throw new Error(`unexpected table ${table}`);
      return query(rows);
    },
  } as never;
}

const engagement = (id: string, updatedAt: string, over: TableRow = {}): TableRow => ({
  id, state: 'eligible', candidate_id: `c-${id}`, role_id: 'role-1', session_id: null, next_eligible_at: null,
  no_answer_attempts: 0, terminal_at: null, inbound_only: false, updated_at: updatedAt, ...over,
});

const DIALABLE: PhoneDueModes = { gate: 'backlog', read: 'dialable' };

/** One pass whose dialable read always fails. `refused` = what admission would refuse as a marked cycle. */
async function pass(
  rows: readonly TableRow[],
  modes: PhoneDueModes,
  opts: { limit?: number; refused?: readonly string[] } = {},
) {
  const offered: string[] = [];
  const fallbacks: string[] = [];
  const deps: PhoneDueDeps = {
    config: {
      screeningEnabled: true, runtimeEnabled: true, dialMode: 'synthetic', dialAllowlist: [], dialScope: 'allowlist',
      slotSeconds: 1_800, reconnectBackoffSeconds: 120, infraDeferBackoffSeconds: 300, ringTimeoutSeconds: 45,
      leaseSeconds: 60, webhookMaxBytes: 65_536, webhookToleranceSeconds: 300,
    },
    reader: {
      ...createPhoneRuntimeReader(tableClient(rows)),
      async activeTestGate() { return null; },
      async listDialableNumbers(input) {
        return new Map(input.candidateIds.map((c) => [c, { digest: c } as unknown as DialableNumber]));
      },
      async listMappingNotEnabled() { return new Set<string>(); },
      async findSessionForEngagement() { return null; },
    },
    stores: {
      async backlog() {
        return { status: 'ok', admission: { controlPresent: true, halted: false, haltReason: null } } as Awaited<ReturnType<PhoneStores['backlog']>>;
      },
    },
    sessions: { async ensureSession(input) { return `session-${input.engagementId}`; } },
    dialer: {
      async dial(input) {
        offered.push(input.engagementId);
        return opts.refused?.includes(input.engagementId) === true
          ? { status: 'refused', refusal: 'admission_refused', detail: 'state_not_admissible' }
          : { status: 'dialing' };
      },
    },
    async liveAppointmentStart() { return ago(60); },
    modes,
    onFallback: (kind) => { fallbacks.push(kind); },
    async listDialableDue() { throw new Error('phone_runtime_due_read_error'); },
  };
  const result = await runPhoneDuePass(deps, { now: NOW, limit: opts.limit ?? 3 });
  return { result, offered, fallbacks };
}

describe('an unused inbound-only cycle in front of an ordinary due row', () => {
  const rows = [
    engagement('called-in', ago(9_000), { inbound_only: true }),
    engagement('ordinary', ago(5_000)),
  ];

  it.each([
    ['a failed list_phone_due pass', DIALABLE, true],
    ['mode legacy', PHONE_DUE_MODES_DEFAULT, false],
  ] as const)('%s: only the ordinary row is offered, even with one slot', async (_name, modes, fellBack) => {
    for (const limit of [1, 3]) {
      const { result, offered, fallbacks } = await pass(rows, modes, { limit });
      expect(offered).toEqual(['ordinary']);
      expect(result.refusals).toEqual({});
      expect(fallbacks.length > 0).toBe(fellBack);
    }
  });

  it('the reconnect batch leaves it out too, and still puts a real reconnect first', async () => {
    const reconnecting = [
      engagement('called-in', ago(9_000), { inbound_only: true, state: 'reconnecting' }),
      engagement('old', ago(8_000)),
      engagement('dropped', ago(600), { state: 'reconnecting' }),
    ];
    for (const modes of [DIALABLE, PHONE_DUE_MODES_DEFAULT]) {
      const { offered, result } = await pass(reconnecting, modes, { limit: 2 });
      expect(offered).toEqual(['dropped', 'old']);
      expect(result.refusals).toEqual({});
    }
  });

  it('the control: with the marker off both rows are offered', async () => {
    const { offered } = await pass(rows.map((r) => ({ ...r, inbound_only: false })), PHONE_DUE_MODES_DEFAULT);
    expect(offered).toEqual(['called-in', 'ordinary']);
  });
});

describe('admission is the second line of defence', () => {
  it('a refused marked cycle counts as state_not_admissible, gives its slot back and the pass goes on', async () => {
    // Marker off = a reader that missed the filter; admission still refuses the first row.
    const rows = [engagement('called-in', ago(9_000)), engagement('ordinary', ago(5_000))];
    const { offered, result } = await pass(rows, PHONE_DUE_MODES_DEFAULT, { refused: ['called-in'] });
    expect(offered).toEqual(['called-in', 'ordinary']);
    expect(result.refusals).toEqual({ 'admission_refused:state_not_admissible': 1 });
    expect(result.dialing).toBe(1);
  });

  it('the test-gate wrapper answers halted with the reason in constraint, and the store keeps both', async () => {
    const stores = createPhoneStores({
      rpc: async () => ({ data: { status: 'halted', constraint: 'state_not_admissible' }, error: null }),
    } as never);
    const answer = await stores.admitTestAttempt!({ testGateId: 'g', engagementId: 'e', kind: 'initial', now: NOW } as never);
    expect(answer.status).toBe('halted');
    // dial.ts reports the constraint, so the pass counts the same key as above.
    expect(answer.detail).toMatchObject({ constraint: 'state_not_admissible' });
  });
});

describe('an inbound attempt is never a dial', () => {
  const answered = { state: 'ended', abandon_reason: null, outcome_class: 'completed', answered_at: ago(60) };
  it.each([['the candidate page', isReachedDial], ['Hiku', reachedDial]] as const)('%s leaves it out of the count', (_n, count) => {
    for (const kind of ['initial', 'no_answer_retry', 'reconnect', 'scheduled', undefined]) {
      expect(count({ ...answered, kind }), String(kind)).toBe(true);
    }
    expect(count({ ...answered, kind: 'inbound' })).toBe(false);
  });
});
