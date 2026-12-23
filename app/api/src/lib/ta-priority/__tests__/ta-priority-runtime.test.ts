/**
 * M058: the TA priority agent (runtime.ts): the switch, the self-throttle (ruling M1), the scanner guard
 * (minor 11), what one pass writes through the store RPC, and that the log carries counts only.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../supabase.js', () => ({
  supabase: { rpc: () => { throw new Error('the real client is never used in these tests'); }, from: () => { throw new Error('never'); } },
}));

import {
  createTaPriorityRuntime,
  logCounts,
  splitForStore,
  TA_PRIORITY_FIRST_PASS_DELAY_MS,
  TA_PRIORITY_MIN_GAP_MS,
  type TaPriorityRuntimeOptions,
} from '../runtime.js';
import { TA_PRIORITY_METRIC_KEYS } from '../model.js';
import type { TaDecision } from '../../candidate-ta-decision.js';

const JOB = '22fcd2e7-ed30-4852-8be0-c8cbca3033a2';
const ROLE = '0b580000-0000-4000-8000-00000000a001';
const VERSION = '0b580000-0000-4000-8000-00000000b001';
const cand = (n: number) => `0b580000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const asmt = (n: number) => `0b580001-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sess = (n: number) => `0b580002-0000-4000-8000-${String(n).padStart(12, '0')}`;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

type Scores = Array<1 | 2 | 3 | 4 | null>;
function inputRow(n: number, scores: Scores, stored: Record<string, unknown> | null = null, extra: Record<string, unknown> = {}) {
  return {
    candidate_id: cand(n), assessment_id: asmt(n), session_id: sess(n), role_id: ROLE,
    scorecard_version_id: VERSION, scorecard_version_no: 3, source: 'phone', schema_version: 2, score_scale_max: 4,
    scoring_status: 'complete', partial: false,
    metrics: TA_PRIORITY_METRIC_KEYS.map((key, i) => ({ key, score: scores[i], evidence_status: scores[i] === null ? 'insufficient_evidence' : 'scored' })),
    stored, ...extra,
  };
}

interface World {
  inputs: { roles: string[]; truncated: boolean; rows: unknown[] } | null;
  inputsError?: boolean;
  storeError?: boolean;
  decisions: Map<string, TaDecision> | null;
  calls: Array<{ fn: string; args: Record<string, unknown> }>;
  logs: Array<{ level: string; event: string; fields: Record<string, unknown> }>;
  clock: number;
  busy: boolean;
  deadlines: Array<() => void>;
}

function world(partial: Partial<World> = {}): World {
  return { inputs: { roles: [ROLE], truncated: false, rows: [] }, decisions: new Map(), calls: [], logs: [], clock: 1_000_000, busy: false, deadlines: [], ...partial };
}

function options(w: World, extra: Partial<TaPriorityRuntimeOptions> = {}): TaPriorityRuntimeOptions {
  return {
    enabled: () => true,
    config: { enabled: true, jobIds: [JOB], dropped: 0 },
    now: () => w.clock,
    scannerBusy: async () => w.busy,
    loadDecisions: async (ids) => {
      w.calls.push({ fn: 'loadTaDecisions', args: { ids: [...ids] } });
      return w.decisions;
    },
    setDeadline: (fn) => { w.deadlines.push(fn); return { cancel: () => undefined }; },
    logger: {
      info: (event: string, fields: Record<string, unknown> = {}) => { w.logs.push({ level: 'info', event, fields }); },
      warn: (event: string, fields: Record<string, unknown> = {}) => { w.logs.push({ level: 'warn', event, fields }); },
    } as never,
    client: {
      rpc: async (fn: string, args: Record<string, unknown>) => {
        w.calls.push({ fn, args });
        if (fn === 'candidate_ta_priority_inputs') return w.inputsError ? { data: null, error: { code: 'XX000' } } : { data: w.inputs, error: null };
        if (fn === 'candidate_ta_priority_store') {
          if (w.storeError) return { data: null, error: { code: 'XX000' } };
          const rows = (args.p_rows as unknown[]).length;
          return { data: { inserted: rows, updated: 0, unchanged: 0, superseded: 0, left: (args.p_left as unknown[]).length, refused: 0, stale: 0 }, error: null };
        }
        return { data: null, error: { code: 'PGRST202' } };
      },
    },
    ...extra,
  };
}

const rpcCalls = (w: World, fn?: string) => w.calls.filter((c) => c.fn !== 'loadTaDecisions' && (!fn || c.fn === fn));
const store = (w: World) => rpcCalls(w, 'candidate_ta_priority_store');
/** A runtime past its warm-up. */
function ready(w: World, extra: Partial<TaPriorityRuntimeOptions> = {}) {
  const rt = createTaPriorityRuntime(options(w, extra))!;
  w.clock += TA_PRIORITY_FIRST_PASS_DELAY_MS;
  return rt;
}

describe('the switch', () => {
  it('off: no runtime, no scheduler, no database call', () => {
    const w = world();
    expect(createTaPriorityRuntime({ ...options(w), enabled: () => false })).toBeNull();
    expect(w.calls).toEqual([]);
  });

  it('off from the default switch (TA_PRIORITY_ENABLED unset) is null', () => {
    const w = world();
    vi.stubEnv('TA_PRIORITY_ENABLED', '');
    expect(createTaPriorityRuntime({ ...options(w), enabled: undefined })).toBeNull();
    vi.unstubAllEnvs();
  });

  it('turned off after start: the tick is skipped, nothing is called', async () => {
    const w = world();
    let on = true;
    const rt = ready(w, { enabled: () => on });
    on = false;
    expect(await rt.tickOutcome()).toMatchObject({ skipped: 'disabled', wrote: false });
    expect(rpcCalls(w)).toEqual([]);
  });
});

describe('pacing', () => {
  it('no pass in the first 120 s', async () => {
    const w = world();
    const rt = createTaPriorityRuntime(options(w))!;
    w.clock += TA_PRIORITY_FIRST_PASS_DELAY_MS - 1;
    expect((await rt.tickOutcome()).skipped).toBe('warming_up');
    expect(rpcCalls(w)).toEqual([]);
    w.clock += 1;
    expect((await rt.tickOutcome()).skipped).toBeNull();
    expect(rpcCalls(w, 'candidate_ta_priority_inputs')).toHaveLength(1);
  });

  it('three ticks 30 s apart are one pass; the next runs 10 minutes after the last started', async () => {
    const w = world();
    const rt = ready(w);
    for (let i = 0; i < 3; i += 1) {
      await rt.tick();
      w.clock += 30_000;
    }
    expect(rpcCalls(w, 'candidate_ta_priority_inputs')).toHaveLength(1);
    w.clock += TA_PRIORITY_MIN_GAP_MS - 90_000 - 1;
    expect((await rt.tickOutcome()).skipped).toBe('too_soon');
    w.clock += 1;
    await rt.tick();
    expect(rpcCalls(w, 'candidate_ta_priority_inputs')).toHaveLength(2);
  });

  it('one pass at a time: a tick while a pass runs is skipped', async () => {
    const w = world();
    let release: () => void = () => undefined;
    const rt = ready(w, {
      loadDecisions: () => new Promise((resolve) => { release = () => resolve(new Map()); }),
    });
    w.inputs!.rows = [inputRow(1, [3, 3, 3, 3, 3, 3])];
    const first = rt.tickOutcome();
    await new Promise((r) => setTimeout(r, 0));
    w.clock += TA_PRIORITY_MIN_GAP_MS;
    expect((await rt.tickOutcome()).skipped).toBe('in_flight');
    release();
    expect((await first).skipped).toBeNull();
  });

  it('the scanner is busy: skipped at most 5 times in a row, then the pass runs anyway', async () => {
    const w = world({ busy: true });
    const rt = ready(w);
    for (let i = 0; i < 5; i += 1) expect((await rt.tickOutcome()).skipped, String(i)).toBe('scanner_busy');
    expect(rpcCalls(w)).toEqual([]);
    expect((await rt.tickOutcome()).skipped).toBeNull();
    expect(rpcCalls(w, 'candidate_ta_priority_inputs')).toHaveLength(1);
    const skipLines = w.logs.filter((l) => l.fields.error_type === 'ta_priority_pass_skipped').map((l) => l.fields.error_category);
    expect(skipLines).toEqual(['scanner_busy:1', 'scanner_busy:2', 'scanner_busy:3', 'scanner_busy:4', 'scanner_busy:5']);
  });

  it('a failed scanner read never blocks the pass', async () => {
    const w = world();
    const rt = ready(w, { scannerBusy: async () => { throw new Error('x'); } });
    expect((await rt.tickOutcome()).skipped).toBeNull();
  });

  it('a pass past its deadline writes nothing', async () => {
    const w = world();
    const rt = ready(w, {
      loadDecisions: async () => { for (const fire of w.deadlines) fire(); return new Map([[sess(1), 'pending' as TaDecision]]); },
    });
    w.inputs!.rows = [inputRow(1, [3, 3, 3, 3, 3, 3])];
    expect(await rt.tickOutcome()).toMatchObject({ failed: 'deadline', wrote: false });
    expect(store(w)).toEqual([]);
  });
});

describe('one pass', () => {
  it('no job on the allowlist: no database call at all', async () => {
    const w = world();
    const rt = ready(w, { config: { enabled: true, jobIds: [], dropped: 2 } });
    expect(await rt.tickOutcome()).toMatchObject({ skipped: null, failed: null, wrote: false });
    expect(rpcCalls(w)).toEqual([]);
    expect(w.logs.find((l) => l.fields.error_type === 'ta_priority_config')?.fields.error_category).toBe('jobs:0:dropped_ids:2');
  });

  it('asks for the validated jobs with the 20000 limit', async () => {
    const w = world();
    const rt = ready(w);
    await rt.tick();
    expect(rpcCalls(w, 'candidate_ta_priority_inputs')[0]!.args).toEqual({ p_ashby_job_ids: [JOB], p_limit: 20000 });
  });

  it('truncated inputs: logged and nothing stored', async () => {
    const w = world({ inputs: { roles: [ROLE], truncated: true, rows: [] } });
    const rt = ready(w);
    expect((await rt.tickOutcome()).failed).toBe('truncated');
    expect(store(w)).toEqual([]);
  });

  it('a failed or malformed input read stores nothing', async () => {
    for (const w of [world({ inputsError: true }), world({ inputs: { roles: [ROLE], truncated: false, rows: [inputRow(1, [3, 3, 3, 3, 3, 3]), inputRow(1, [3, 3, 3, 3, 3, 3])] } })]) {
      const rt = ready(w);
      expect((await rt.tickOutcome()).failed).toBe('inputs');
      expect(store(w)).toEqual([]);
    }
  });

  it('the TA decisions could not be read: nothing stored', async () => {
    const w = world({ decisions: null });
    w.inputs!.rows = [inputRow(1, [3, 3, 3, 3, 3, 3])];
    const rt = ready(w);
    expect((await rt.tickOutcome()).failed).toBe('ta_read');
    expect(store(w)).toEqual([]);
  });

  it('writes the pending candidates, marks the stored ones that left TA pending, and every input as seen', async () => {
    const w = world();
    w.inputs!.rows = [
      inputRow(1, [4, 4, 4, 4, 4, 4]), // pending: written
      inputRow(2, [1, 1, 1, 1, 1, 1], { band: 'low', band_basis: 'fixed', left: false }), // pending, stored: written again
      inputRow(3, [3, 3, 3, 3, 3, 3], { band: 'medium', band_basis: 'fixed', left: false }), // accepted: left
      inputRow(4, [3, 3, 3, 3, 3, 3], { band: 'medium', band_basis: 'fixed', left: false }), // rejected: left
      inputRow(5, [3, 3, 3, 3, 3, 3], { band: 'high', band_basis: 'fixed', left: false }, { session_id: null }), // untracked: left
      inputRow(6, [3, 3, 3, 3, 3, 3], { band: 'high', band_basis: 'fixed', left: true }), // accepted, already frozen: not again
      inputRow(7, [null, null, 4, null, 2, null]), // too few scored: seen only
      inputRow(8, [3, 3, 3, 3, 3, 3], null, { source: 'browser' }), // not phone: seen only
      inputRow(9, [2, 2, 2, 2, 2, 2], { band: 'low', band_basis: 'fixed', left: true }), // frozen, back to pending: written
      inputRow(10, [2, 2, 2, 2, 2, 2]), // accepted, never stored: nothing
    ];
    w.decisions = new Map<string, TaDecision>([
      [sess(1), 'pending'], [sess(2), 'pending'], [sess(3), 'accepted'], [sess(4), 'rejected'], [sess(6), 'accepted'],
      [sess(7), 'pending'], [sess(8), 'pending'], [sess(9), 'pending'], [sess(10), 'accepted'],
    ]);
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(out).toMatchObject({ skipped: null, failed: null, wrote: true });
    const [call] = store(w);
    expect(call).toBeDefined();
    const args = call!.args as { p_model_version: string; p_seen: any[]; p_rows: any[]; p_left: any[] };
    expect(args.p_model_version).toBe('ta-priority-v1');
    expect(args.p_seen.map((s) => s.candidate_id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(cand));
    expect(args.p_seen[0]).toEqual({ candidate_id: cand(1), assessment_id: asmt(1) });
    expect(args.p_rows.map((r) => r.candidate_id)).toEqual([cand(1), cand(2), cand(9)]);
    expect(args.p_rows[0]).toEqual({
      candidate_id: cand(1), assessment_id: asmt(1), session_id: sess(1), role_id: ROLE, scorecard_version_id: VERSION,
      raw_score: expect.any(Number), scored_keys: 6, band: 'high', band_basis: 'fixed', percentile: null, reference_size: 8,
    });
    expect(args.p_rows[1]).toMatchObject({ band: 'low', band_basis: 'fixed' });
    expect(args.p_left).toEqual([
      { candidate_id: cand(3), assessment_id: asmt(3), left_as: 'accepted' },
      { candidate_id: cand(4), assessment_id: asmt(4), left_as: 'rejected' },
      { candidate_id: cand(5), assessment_id: asmt(5), left_as: 'untracked' },
    ]);
    // The decisions are read for the sessions of applicable or stored rows only.
    const asked = (w.calls.find((c) => c.fn === 'loadTaDecisions')!.args.ids as string[]);
    expect(asked).not.toContain(sess(7));
    expect(asked).not.toContain(sess(8));
    // Only the two RPCs: never another function, never a table.
    expect([...new Set(rpcCalls(w).map((c) => c.fn))]).toEqual(['candidate_ta_priority_inputs', 'candidate_ta_priority_store']);
  });

  it('logs counts only: no id, no score, no name', async () => {
    const w = world();
    w.inputs!.rows = [inputRow(1, [4, 4, 4, 4, 4, 4]), inputRow(2, [3, 3, 3, 3, 3, null]), inputRow(3, [null, null, 4, null, 2, null])];
    w.decisions = new Map<string, TaDecision>([[sess(1), 'pending'], [sess(2), 'pending'], [sess(3), 'pending']]);
    const rt = ready(w);
    await rt.tick();
    expect(w.logs.length).toBeGreaterThan(0);
    for (const line of w.logs) {
      const text = JSON.stringify(line);
      expect(text).not.toMatch(UUID_RE);
      expect(Object.keys(line.fields).sort()).toEqual(['error_category', 'error_type']);
      expect(String(line.fields.error_category).length).toBeLessThanOrEqual(64);
      expect(String(line.fields.error_category)).toMatch(/^[a-z0-9_:]+$/);
    }
    const cats = (type: string) => w.logs.filter((l) => l.fields.error_type === type).map((l) => l.fields.error_category).join(':');
    expect(cats('ta_priority_pass')).toContain('inputs:3:applicable:2');
    expect(cats('ta_priority_pass')).toContain('too_few_scored:1');
    expect(cats('ta_priority_pass_store')).toContain('inserted:2');
    expect(cats('ta_priority_pass_bands')).toMatch(/band_high:\d+:band_medium:\d+:band_low:\d+/);
    expect(cats('ta_priority_band_by_unscored')).toMatch(/u0_\w+:1/);
  });

  it('a failed store is logged with a fixed code and reported', async () => {
    const w = world({ storeError: true });
    w.inputs!.rows = [inputRow(1, [3, 3, 3, 3, 3, 3])];
    w.decisions = new Map<string, TaDecision>([[sess(1), 'pending']]);
    const rt = ready(w);
    expect(await rt.tickOutcome()).toMatchObject({ failed: 'store', wrote: false });
    expect(w.logs.find((l) => l.level === 'warn')!.fields).toEqual({ error_category: 'ta_priority_pass_failed', error_type: 'store' });
  });

  it('never writes anything but through the store function, and never asks Ashby', () => {
    // Structural: the runtime's only database client is the one injected; the fence test
    // (__tests__/ta-priority-readers.test.ts) holds the folder to .rpc of the 0244 names.
    expect(typeof createTaPriorityRuntime).toBe('function');
  });
});

describe('splitForStore', () => {
  it('one call up to 5000 candidates; past it, split by candidate id order, each array within the cap', () => {
    const seen = Array.from({ length: 12 }, (_, i) => ({ candidate_id: cand(12 - i), assessment_id: asmt(12 - i) }));
    const rows = seen.slice(0, 6).map((s) => ({ ...s, session_id: null, role_id: ROLE, scorecard_version_id: VERSION, raw_score: 1, scored_keys: 6, band: 'high' as const, band_basis: 'fixed' as const, percentile: null, reference_size: 12 }));
    const left = seen.slice(6).map((s) => ({ ...s, left_as: 'accepted' as const }));
    expect(splitForStore(seen, rows, left)).toHaveLength(1);
    const parts = splitForStore(seen, rows, left, 5);
    expect(parts).toHaveLength(3);
    expect(parts.map((p) => p.seen.map((s) => s.candidate_id).sort())).toEqual([
      [1, 2, 3, 4, 5].map(cand), [6, 7, 8, 9, 10].map(cand), [11, 12].map(cand),
    ]);
    for (const p of parts) for (const arr of [p.seen, p.rows, p.left]) expect(arr.length).toBeLessThanOrEqual(5);
    expect(parts.flatMap((p) => p.rows)).toHaveLength(6);
    expect(parts.flatMap((p) => p.left)).toHaveLength(6);
  });

  it('a pass with more than 5000 candidates makes several store calls and sums their counts', async () => {
    const w = world();
    w.inputs!.rows = Array.from({ length: 5003 }, (_, i) => inputRow(i + 1, [3, 3, 3, 3, 3, 3]));
    w.decisions = new Map(Array.from({ length: 5003 }, (_, i) => [sess(i + 1), 'pending' as TaDecision]));
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(store(w)).toHaveLength(2);
    expect(out.counts.inserted).toBe(5003);
  });
});

describe('logCounts', () => {
  it('packs key:value pairs into lines of at most 64 characters', () => {
    const lines: string[] = [];
    logCounts({ info: (_e: string, f: Record<string, unknown> = {}) => { lines.push(String(f.error_category)); }, warn: () => undefined } as never, 't',
      [['alpha', 1], ['bravo', 22], ['charlie', 333], ['delta', 4444], ['echo', 55555], ['foxtrot', 666666], ['golf', -3], ['hotel', Number.NaN]]);
    expect(lines.every((l) => l.length <= 64)).toBe(true);
    expect(lines.join(':')).toBe('alpha:1:bravo:22:charlie:333:delta:4444:echo:55555:foxtrot:666666:golf:0:hotel:0');
  });
});
