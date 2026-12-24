/**
 * M060: the accent listening agent (runtime.ts): the switch and the configuration, the self-throttle and backlog
 * pacing, the claim, the signed-link origin check (our own faults are never stored), the 150 s budget, the circuit
 * breaker (failures open it, busy does not), stop() aborting the request in flight, what is stored for each outcome
 * (a failure only after the scorer took the job), `changed` from the store, the per-key limit on unstored tries,
 * the 20 s bound on every signing and database call, and counts-only logs.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../supabase.js', () => ({
  supabase: { rpc: () => { throw new Error('the real client is never used in these tests'); }, from: () => { throw new Error('never'); }, storage: { from: () => { throw new Error('never'); } } },
}));

import {
  ACCENT_BACKLOG_GAP_MS,
  ACCENT_BREAKER_PAUSE_MS,
  ACCENT_FIRST_PASS_DELAY_MS,
  ACCENT_PASS_BUDGET_MS,
  ACCENT_REST_GAP_MS,
  ACCENT_UNSTORED_TRIES,
  createAccentAudioRuntime,
  isAllowedSignedUrl,
  storedFailureCode,
  type AccentAudioRuntimeOptions,
} from '../runtime.js';
import type { AccentScorer, ScoreOutcome } from '../client.js';
import { ACCENT_MODEL_VERSION } from '../reader.js';

const STORAGE = 'https://test-project.supabase.co';
const BUCKET = 'recordings_v2';
const cand = (n: number) => `0b600000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const att = (n: number, i = 1) => `0b600001-0000-4000-8000-${String(n * 10 + i).padStart(12, '0')}`;
const key = (n: number) => n.toString(16).padStart(64, '0');
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TOKEN = 'x'.repeat(40);

function inputRow(n: number, legs = 1) {
  return {
    candidate_id: cand(n),
    recordings_key: key(n),
    recordings: Array.from({ length: legs }, (_, i) => ({ attempt_id: att(n, i + 1), object_key: `phone-${att(n, i + 1)}-egress.mp3` })),
  };
}

const OK: ScoreOutcome = { kind: 'result', result: { status: 'ok', score: 0.52, speechSeconds: 140, calls: 1, code: null } };

interface World {
  clock: number;
  inputs: { truncated: boolean; rows: unknown[] };
  inputsError?: boolean;
  claims: Record<string, string>;
  storeError?: boolean;
  /** What the store answers per candidate (default `stored`). */
  storeAnswers: Record<string, string>;
  /** RPC functions that never answer. */
  hang: Set<string>;
  calls: Array<{ fn: string; args: Record<string, unknown> }>;
  scored: Array<{ key: string; urls: string[] }>;
  /** What the scorer answers, in order (the last repeats). */
  answers: ScoreOutcome[];
  /** Advance the clock by this much during each scorer call. */
  scoreMs: number;
  signs: string[];
  signed: (objectKey: string) => string | null;
  logs: Array<{ level: string; event: string; fields: Record<string, unknown> }>;
  busy: boolean;
}

function world(partial: Partial<World> = {}): World {
  return {
    clock: 1_000_000, inputs: { truncated: false, rows: [] }, claims: {}, storeAnswers: {}, hang: new Set(), calls: [], scored: [],
    answers: [OK], scoreMs: 1_000,
    signs: [], signed: (k) => `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`, logs: [], busy: false, ...partial,
  };
}

function scorerOf(w: World): AccentScorer {
  let i = 0;
  return {
    async score(k, urls) {
      w.scored.push({ key: k, urls: [...urls] });
      w.clock += w.scoreMs;
      const a = w.answers[Math.min(i, w.answers.length - 1)]!;
      i += 1;
      return a;
    },
  };
}

function options(w: World, extra: Partial<AccentAudioRuntimeOptions> = {}): AccentAudioRuntimeOptions {
  return {
    enabled: () => true,
    config: { ok: true, scorerUrl: 'http://scorer.flycast', token: TOKEN },
    now: () => w.clock,
    scannerBusy: async () => w.busy,
    scorer: scorerOf(w),
    sign: async (k) => { w.signs.push(k); return w.signed(k); },
    storageOrigin: STORAGE,
    bucket: BUCKET,
    logger: {
      info: (event: string, fields: Record<string, unknown> = {}) => { w.logs.push({ level: 'info', event, fields }); },
      warn: (event: string, fields: Record<string, unknown> = {}) => { w.logs.push({ level: 'warn', event, fields }); },
    } as never,
    client: {
      rpc: async (fn: string, args: Record<string, unknown>) => {
        w.calls.push({ fn, args });
        if (w.hang.has(fn)) return new Promise<never>(() => undefined);
        if (fn === 'candidate_accent_audio_inputs') return w.inputsError ? { data: null, error: { code: 'XX000' } } : { data: w.inputs, error: null };
        if (fn === 'candidate_accent_claim') return { data: w.claims[args.p_candidate_id as string] ?? 'claimed', error: null };
        if (fn === 'candidate_accent_store') {
          return w.storeError ? { data: null, error: { code: 'XX000' } }
            : { data: w.storeAnswers[args.p_candidate_id as string] ?? 'stored', error: null };
        }
        return { data: null, error: { code: 'PGRST202' } };
      },
    },
    ...extra,
  };
}

const rpc = (w: World, fn: string) => w.calls.filter((c) => c.fn === fn);
const stores = (w: World) => rpc(w, 'candidate_accent_store').map((c) => c.args);
function ready(w: World, extra: Partial<AccentAudioRuntimeOptions> = {}) {
  const rt = createAccentAudioRuntime(options(w, extra))!;
  w.clock += ACCENT_FIRST_PASS_DELAY_MS;
  return rt;
}

describe('the switch and the configuration', () => {
  it('off: no runtime, no scheduler, no call', () => {
    const w = world();
    expect(createAccentAudioRuntime({ ...options(w), enabled: () => false })).toBeNull();
    expect(w.calls).toEqual([]);
  });

  it('off from the default switch (ACCENT_AUDIO_ENABLED unset) is null', () => {
    const w = world();
    vi.stubEnv('ACCENT_AUDIO_ENABLED', '');
    expect(createAccentAudioRuntime({ ...options(w), enabled: undefined })).toBeNull();
    vi.unstubAllEnvs();
  });

  it('on but no URL or no token: no runtime, no timer, one fixed-code warning', () => {
    vi.useFakeTimers();
    try {
      for (const env of [
        { ACCENT_AUDIO_ENABLED: 'on', ACCENT_SCORER_TOKEN: TOKEN },
        { ACCENT_AUDIO_ENABLED: 'on', ACCENT_SCORER_URL: 'http://scorer.flycast' },
        { ACCENT_AUDIO_ENABLED: 'on', ACCENT_SCORER_URL: 'http://scorer.flycast', ACCENT_SCORER_TOKEN: 'replace_me' },
      ]) {
        const w = world();
        for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
        expect(createAccentAudioRuntime({ ...options(w), enabled: undefined, config: undefined })).toBeNull();
        vi.unstubAllEnvs();
        expect(w.calls).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
        expect(w.logs).toHaveLength(1);
        expect(w.logs[0]!.fields.error_category).toBe('accent_audio_not_started');
        expect(JSON.stringify(w.logs)).not.toContain('scorer.flycast');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('built, but nothing armed until the scheduler starts', () => {
    vi.useFakeTimers();
    try {
      const w = world();
      const rt = createAccentAudioRuntime(options(w));
      expect(rt).not.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('turned off after start: the tick is skipped, nothing is called', async () => {
    const w = world();
    let on = true;
    const rt = ready(w, { enabled: () => on });
    on = false;
    expect((await rt.tickOutcome()).skipped).toBe('disabled');
    expect(w.calls).toEqual([]);
  });
});

describe('pacing', () => {
  it('no pass in the first 2 minutes', async () => {
    const w = world();
    const rt = createAccentAudioRuntime(options(w))!;
    w.clock += ACCENT_FIRST_PASS_DELAY_MS - 1;
    expect((await rt.tickOutcome()).skipped).toBe('warming_up');
    expect(w.calls).toEqual([]);
    w.clock += 1;
    expect((await rt.tickOutcome()).skipped).toBeNull();
    expect(rpc(w, 'candidate_accent_audio_inputs')).toHaveLength(1);
  });

  it('at rest: the next pass starts 10 minutes after the last one started', async () => {
    const w = world({ inputs: { truncated: false, rows: [inputRow(1)] } });
    const rt = ready(w);
    const start = w.clock;
    await rt.tick();
    w.clock = start + ACCENT_REST_GAP_MS - 1;
    expect((await rt.tickOutcome()).skipped).toBe('too_soon');
    w.clock += 1;
    expect((await rt.tickOutcome()).skipped).toBeNull();
    expect(rpc(w, 'candidate_accent_audio_inputs')).toHaveLength(2);
  });

  it('backlog (truncated read): the next pass may start 15 s after the last one ended', async () => {
    const w = world({ inputs: { truncated: true, rows: [inputRow(1)] } });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(out.backlog).toBe(true);
    const ended = w.clock;
    w.clock = ended + ACCENT_BACKLOG_GAP_MS - 1;
    expect((await rt.tickOutcome()).skipped).toBe('too_soon');
    w.clock += 1;
    expect((await rt.tickOutcome()).skipped).toBeNull();
  });

  it('the 150 s budget: no new candidate after it; the rest is left for a backlog pass', async () => {
    const w = world({ inputs: { truncated: false, rows: [1, 2, 3, 4, 5].map((n) => inputRow(n)) }, scoreMs: 60_000 });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    // 0 s, 60 s, 120 s start; at 180 s the budget (150 s) is spent.
    expect(w.scored).toHaveLength(3);
    expect(out.stopped).toBe('budget');
    expect(out.counts.left).toBe(2);
    expect(out.backlog).toBe(true);
    expect(ACCENT_PASS_BUDGET_MS).toBe(150_000);
  });

  it('one pass at a time: a tick while a pass runs is skipped', async () => {
    const w = world({ inputs: { truncated: false, rows: [inputRow(1)] } });
    let release: () => void = () => undefined;
    const rt = ready(w, {
      scorer: { score: () => new Promise((resolve) => { release = () => resolve(OK); }) },
    });
    const first = rt.tickOutcome();
    await vi.waitFor(() => expect(rpc(w, 'candidate_accent_claim')).toHaveLength(1));
    expect((await rt.tickOutcome()).skipped).toBe('in_flight');
    release();
    expect((await first).skipped).toBeNull();
  });

  it('the scanner guard: skipped while the resume scanner is busy, at most five times in a row', async () => {
    const w = world({ busy: true });
    const rt = ready(w);
    for (let i = 0; i < 5; i += 1) expect((await rt.tickOutcome()).skipped).toBe('scanner_busy');
    expect((await rt.tickOutcome()).skipped).toBeNull();
    expect(rpc(w, 'candidate_accent_audio_inputs')).toHaveLength(1);
  });
});

describe('one candidate', () => {
  it('claims, signs exactly the returned object keys, sends them oldest first under the recordings key, stores the result', async () => {
    const w = world({ inputs: { truncated: false, rows: [inputRow(1, 3)] } });
    const rt = ready(w);
    expect(await rt.tick()).toBe(true);
    expect(rpc(w, 'candidate_accent_claim').map((c) => c.args)).toEqual([{
      p_candidate_id: cand(1), p_model_version: ACCENT_MODEL_VERSION, p_recordings_key: key(1), p_ttl_seconds: 360,
    }]);
    expect(w.signs).toEqual([1, 2, 3].map((i) => `phone-${att(1, i)}-egress.mp3`));
    expect(w.scored).toEqual([{ key: key(1), urls: w.signs.map((k) => `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`) }]);
    expect(stores(w)).toEqual([{
      p_candidate_id: cand(1), p_model_version: ACCENT_MODEL_VERSION, p_recordings_key: key(1), p_status: 'ok', p_score: 0.52,
      p_speech_seconds: 140, p_calls: 1, p_code: null,
    }]);
    expect(rpc(w, 'candidate_accent_audio_inputs')[0]!.args).toEqual({ p_model_version: ACCENT_MODEL_VERSION, p_limit: 20 });
  });

  it('claim lost (held, not due, refused, gone): skipped, nothing signed, sent or stored', async () => {
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3, 4].map((n) => inputRow(n)) },
      claims: { [cand(1)]: 'held', [cand(2)]: 'not_due', [cand(3)]: 'refused', [cand(4)]: 'gone' },
    });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(w.signs).toEqual([]);
    expect(w.scored).toEqual([]);
    expect(stores(w)).toEqual([]);
    expect(out.counts).toMatchObject({ held: 1, not_due: 1, refused: 1, gone: 1, claimed: 0 });
  });

  it('a link off the storage origin or outside the bucket path: our fault, never stored or sent; a breaker failure', async () => {
    const bad = new Map<string, string>([
      [`phone-${att(1, 1)}-egress.mp3`, 'https://evil.example.test/storage/v1/object/sign/recordings_v2/x?token=t'],
      [`phone-${att(2, 1)}-egress.mp3`, `${STORAGE}/storage/v1/object/public/recordings_v2/x`],
      [`phone-${att(3, 1)}-egress.mp3`, `${STORAGE}/storage/v1/object/sign/other_bucket/x?token=t`],
    ]);
    const w = world({ inputs: { truncated: false, rows: [1, 2, 3, 4].map((n) => inputRow(n)) } });
    w.signed = (k) => bad.get(k) ?? `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`;
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(w.scored.map((s) => s.key)).toEqual([key(4)]);
    expect(stores(w).map((s) => [s.p_candidate_id, s.p_status, s.p_code])).toEqual([[cand(4), 'ok', null]]);
    expect(out.counts).toMatchObject({ not_allowed_url: 3, scorer_failures: 3, claimed: 4, stored: 1 });
  });

  it('a link storage would not mint: our fault, never stored, nothing sent', async () => {
    const w = world({ inputs: { truncated: false, rows: [inputRow(1, 2)] } });
    w.signed = () => null;
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(w.scored).toEqual([]);
    expect(stores(w)).toEqual([]);
    expect(out.counts).toMatchObject({ sign_failed: 1, scorer_failures: 1 });
  });

  it('five of our own link faults open the breaker like scorer failures', async () => {
    const w = world({ inputs: { truncated: false, rows: [1, 2, 3, 4, 5, 6].map((n) => inputRow(n)) } });
    w.signed = () => null;
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(out.stopped).toBe('breaker');
    expect(out.counts.sign_failed).toBe(5);
    expect(stores(w)).toEqual([]);
  });

  it('every result status is stored with its code; score only with ok', async () => {
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3].map((n) => inputRow(n)) },
      answers: [
        { kind: 'result', result: { status: 'too_short', score: null, speechSeconds: 8, calls: 1, code: null } },
        { kind: 'result', result: { status: 'unusable', score: null, speechSeconds: null, calls: 1, code: 'mono_or_empty' } },
        { kind: 'result', result: { status: 'failed', score: null, speechSeconds: null, calls: null, code: 'download_failed' } },
      ],
    });
    const rt = ready(w);
    await rt.tick();
    expect(stores(w).map((s) => [s.p_status, s.p_score, s.p_speech_seconds, s.p_code])).toEqual([
      ['too_short', null, 8, null], ['unusable', null, null, 'mono_or_empty'], ['failed', null, null, 'download_failed'],
    ]);
  });

  it('after the scorer took the job (200), any end without a valid result is stored failed: timeout or internal', async () => {
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3, 4, 5].map((n) => inputRow(n)) },
      answers: [
        { kind: 'failure', failure: 'silence', accepted: true }, { kind: 'failure', failure: 'wall_timeout', accepted: true },
        { kind: 'failure', failure: 'no_result', accepted: true }, { kind: 'failure', failure: 'bad_response', accepted: true },
        { kind: 'failure', failure: 'connection', accepted: true },
      ],
    });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(stores(w).map((s) => [s.p_candidate_id, s.p_status, s.p_code])).toEqual([
      [cand(1), 'failed', 'timeout'], [cand(2), 'failed', 'timeout'], [cand(3), 'failed', 'internal'],
      [cand(4), 'failed', 'internal'], [cand(5), 'failed', 'internal'],
    ]);
    expect(out.counts).toMatchObject({ failed: 5, scorer_failures: 5, stored: 5 });
  });

  it('before the scorer took the job (or no first line): nothing stored, a breaker failure', async () => {
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3, 4].map((n) => inputRow(n)) },
      answers: [
        { kind: 'failure', failure: 'connection', accepted: false }, { kind: 'failure', failure: 'unauthorized', accepted: false },
        { kind: 'failure', failure: 'http_error', accepted: false }, { kind: 'failure', failure: 'first_line_timeout', accepted: true },
      ],
    });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(stores(w)).toEqual([]);
    expect(out.counts).toMatchObject({ scorer_failures: 4, failed: 0 });
  });

  it('storedFailureCode: the rule in one place', () => {
    expect(storedFailureCode('silence', true)).toBe('timeout');
    expect(storedFailureCode('wall_timeout', true)).toBe('timeout');
    for (const f of ['no_result', 'bad_response', 'connection', 'http_error'] as const) expect(storedFailureCode(f, true)).toBe('internal');
    for (const f of ['silence', 'connection', 'unauthorized', 'bad_request', 'http_error', 'first_line_timeout'] as const) {
      expect(storedFailureCode(f, false)).toBeNull();
    }
    expect(storedFailureCode('first_line_timeout', true)).toBeNull();
    expect(storedFailureCode('aborted', true)).toBeNull();
  });

  it('the store answers changed (or refused): counted, not a failure, the pass goes on', async () => {
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3].map((n) => inputRow(n)) },
      storeAnswers: { [cand(1)]: 'changed', [cand(2)]: 'refused' },
    });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(out.failed).toBeNull();
    expect(out.counts).toMatchObject({ changed: 1, refused: 1, stored: 1, scorer_failures: 0 });
    expect(w.scored).toHaveLength(3);
  });
});

describe('a candidate that keeps failing without a stored result', () => {
  it('the same key is tried at most 3 times per process, then skipped before the claim', async () => {
    const w = world({
      inputs: { truncated: false, rows: [inputRow(1)] },
      answers: [{ kind: 'failure', failure: 'connection', accepted: false }],
    });
    const rt = ready(w);
    for (let i = 0; i < ACCENT_UNSTORED_TRIES; i += 1) {
      const out = await rt.tickOutcome();
      expect(out.counts.claimed, `pass ${i}`).toBe(1);
      w.clock += ACCENT_REST_GAP_MS;
    }
    const out = await rt.tickOutcome();
    expect(out.counts).toMatchObject({ skipped_repeat: 1, claimed: 0 });
    expect(rpc(w, 'candidate_accent_claim')).toHaveLength(ACCENT_UNSTORED_TRIES);
    expect(w.scored).toHaveLength(ACCENT_UNSTORED_TRIES);
    expect(stores(w)).toEqual([]);
  });

  it('a new recordings key of the same candidate starts again; a stored result clears the count', async () => {
    const w = world({ inputs: { truncated: false, rows: [inputRow(1)] } });
    w.signed = () => null;
    const rt = ready(w);
    for (let i = 0; i < ACCENT_UNSTORED_TRIES; i += 1) { await rt.tickOutcome(); w.clock += ACCENT_REST_GAP_MS; }
    expect((await rt.tickOutcome()).counts.skipped_repeat).toBe(1);
    w.clock += ACCENT_REST_GAP_MS;
    w.inputs = { truncated: false, rows: [{ ...inputRow(1), recordings_key: key(99) }] };
    w.signed = (k) => `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`;
    expect((await rt.tickOutcome()).counts).toMatchObject({ claimed: 1, stored: 1, skipped_repeat: 0 });
  });
});

describe('every signing and database call is bounded', () => {
  const stuck = { callTimeoutMs: 50 };

  it('a sign that never answers: our fault after the bound, nothing stored, the pass goes on', async () => {
    const w = world({ inputs: { truncated: false, rows: [1, 2].map((n) => inputRow(n)) } });
    const rt = ready(w, {
      ...stuck,
      sign: async (k) => (k.includes(att(1, 1)) ? new Promise<string | null>(() => undefined) : `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`),
    });
    const out = await rt.tickOutcome();
    expect(out.counts).toMatchObject({ sign_failed: 1, stored: 1 });
    expect(w.scored.map((s) => s.key)).toEqual([key(2)]);
    expect(stores(w).map((s) => s.p_candidate_id)).toEqual([cand(2)]);
  });

  for (const [fn, stage] of [
    ['candidate_accent_audio_inputs', 'inputs'], ['candidate_accent_claim', 'claim'], ['candidate_accent_store', 'store'],
  ] as const) {
    it(`${fn} that never answers: the pass ends as failed ${stage}, no pass stays in flight`, async () => {
      const w = world({ inputs: { truncated: false, rows: [1, 2].map((n) => inputRow(n)) } });
      w.hang.add(fn);
      const rt = ready(w, stuck);
      const out = await rt.tickOutcome();
      expect(out.failed).toBe(stage);
      expect(w.logs.some((l) => l.fields.error_type === `${stage}_timeout`)).toBe(true);
      w.clock += ACCENT_REST_GAP_MS;
      expect((await rt.tickOutcome()).skipped).toBeNull();
    });
  }

  it('stop() during a call that never answers returns at once (the default 20 s bound is not waited)', async () => {
    const w = world({ inputs: { truncated: false, rows: [inputRow(1)] } });
    w.hang.add('candidate_accent_claim');
    const rt = ready(w);
    const pass = rt.tickOutcome();
    await vi.waitFor(() => expect(rpc(w, 'candidate_accent_claim')).toHaveLength(1));
    const t0 = Date.now();
    await rt.stop();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect((await pass).stopped).toBe('aborted');
  });
});

describe('busy and the breaker', () => {
  it('busy (429): nothing stored, the pass ends, the next tick may try soon; not a breaker failure', async () => {
    const w = world({ inputs: { truncated: false, rows: [1, 2].map((n) => inputRow(n)) }, answers: [{ kind: 'busy' }] });
    const rt = ready(w);
    for (let i = 0; i < 7; i += 1) {
      const out = await rt.tickOutcome();
      expect(out.skipped, `tick ${i}`).toBeNull();
      expect(out.stopped).toBe('busy');
      expect(out.backlog).toBe(true);
      w.clock += ACCENT_BACKLOG_GAP_MS;
    }
    expect(w.scored).toHaveLength(7);
    expect(stores(w)).toEqual([]);
    expect(w.logs.some((l) => l.fields.error_type === 'accent_breaker_open')).toBe(false);
  });

  it('five scorer failures in a row open it for 15 minutes: the pass stops and no pass starts meanwhile', async () => {
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3, 4, 5, 6, 7].map((n) => inputRow(n)) },
      answers: [{ kind: 'failure', failure: 'http_error', accepted: false }],
    });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(w.scored).toHaveLength(5);
    expect(out.stopped).toBe('breaker');
    expect(w.logs.some((l) => l.fields.error_type === 'accent_breaker_open')).toBe(true);
    w.clock += ACCENT_REST_GAP_MS;
    expect((await rt.tickOutcome()).skipped).toBe('breaker_open');
    w.clock += ACCENT_BREAKER_PAUSE_MS;
    expect((await rt.tickOutcome()).skipped).toBeNull();
  });

  it('a success between failures resets the count', async () => {
    const fail: ScoreOutcome = { kind: 'failure', failure: 'connection', accepted: false };
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => inputRow(n)) },
      answers: [fail, fail, fail, fail, OK, fail, fail, fail],
    });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(w.scored).toHaveLength(8);
    expect(out.stopped).toBeNull();
  });
});

describe('stop', () => {
  it('aborts the request in flight and returns at once; nothing is stored', async () => {
    const w = world({ inputs: { truncated: false, rows: [1, 2].map((n) => inputRow(n)) } });
    let sawAbort = false;
    const rt = ready(w, {
      scorer: {
        score: (_k, _u, signal) => new Promise<ScoreOutcome>((resolve) => {
          signal?.addEventListener('abort', () => { sawAbort = true; resolve({ kind: 'failure', failure: 'aborted', accepted: true }); }, { once: true });
        }),
      },
    });
    const pass = rt.tickOutcome();
    await vi.waitFor(() => expect(rpc(w, 'candidate_accent_claim')).toHaveLength(1));
    const t0 = Date.now();
    await rt.stop();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(sawAbort).toBe(true);
    const out = await pass;
    expect(out.stopped).toBe('aborted');
    expect(stores(w)).toEqual([]);
    expect(rpc(w, 'candidate_accent_claim')).toHaveLength(1);
    expect((await rt.tickOutcome()).skipped).toBe('stopping');
  });
});

describe('failures of the database', () => {
  it('a failed input read: logged as a code, nothing else called', async () => {
    const w = world({ inputsError: true });
    const rt = ready(w);
    expect((await rt.tickOutcome()).failed).toBe('inputs');
    expect(w.calls.map((c) => c.fn)).toEqual(['candidate_accent_audio_inputs']);
  });

  it('a malformed input answer is refused whole', async () => {
    const w = world({ inputs: { truncated: false, rows: [{ ...inputRow(1), recordings: [] }] } });
    const rt = ready(w);
    expect((await rt.tickOutcome()).failed).toBe('inputs');
    expect(rpc(w, 'candidate_accent_claim')).toEqual([]);
  });

  it('a failed store stops the pass', async () => {
    const w = world({ inputs: { truncated: false, rows: [1, 2].map((n) => inputRow(n)) }, storeError: true });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(out.failed).toBe('store');
    expect(w.scored).toHaveLength(1);
  });
});

describe('the log', () => {
  it('carries counts only: never an id, a URL, a key or a score', async () => {
    const w = world({
      inputs: { truncated: true, rows: [1, 2, 3].map((n) => inputRow(n, 2)) },
      answers: [OK, { kind: 'failure', failure: 'silence', accepted: true }, { kind: 'busy' }],
    });
    const rt = ready(w);
    await rt.tick();
    expect(w.logs.length).toBeGreaterThan(0);
    const text = JSON.stringify(w.logs);
    expect(text).not.toMatch(UUID_RE);
    expect(text).not.toContain('http');
    expect(text).not.toContain('phone-');
    expect(text).not.toContain(key(1));
    expect(text).not.toContain('0.52');
    for (const l of w.logs) {
      expect(['unknown_event', 'db_error']).toContain(l.event);
      for (const v of Object.values(l.fields)) expect(String(v)).toMatch(/^[a-z_]+(:[a-z_0-9]+)*$|^[a-z_0-9:]+$/);
    }
  });
});

describe('isAllowedSignedUrl', () => {
  it('same origin and the bucket\'s signed path only', () => {
    expect(isAllowedSignedUrl(`${STORAGE}/storage/v1/object/sign/${BUCKET}/a.mp3?token=t`, STORAGE, BUCKET)).toBe(true);
    expect(isAllowedSignedUrl(`http://test-project.supabase.co/storage/v1/object/sign/${BUCKET}/a.mp3`, STORAGE, BUCKET)).toBe(false);
    expect(isAllowedSignedUrl(`https://test-project.supabase.co:444/storage/v1/object/sign/${BUCKET}/a.mp3`, STORAGE, BUCKET)).toBe(false);
    expect(isAllowedSignedUrl(`https://user@test-project.supabase.co/storage/v1/object/sign/${BUCKET}/a.mp3`, STORAGE, BUCKET)).toBe(false);
    expect(isAllowedSignedUrl(`${STORAGE}/storage/v1/object/sign/${BUCKET}`, STORAGE, BUCKET)).toBe(false);
    expect(isAllowedSignedUrl('not a url', STORAGE, BUCKET)).toBe(false);
  });
});
