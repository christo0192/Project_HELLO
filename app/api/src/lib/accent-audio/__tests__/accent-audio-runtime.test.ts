/**
 * M060: the accent listening agent (runtime.ts): the switch and the configuration, the self-throttle and backlog
 * pacing, the claim, the signed-link origin check (our own faults are never stored), the 150 s budget, the circuit
 * breaker (failures open it, busy does not), stop() aborting the request in flight, what is stored for each outcome
 * (a failure only after the scorer took the job), `changed` from the store, the per-key limit on unstored tries (it
 * expires after 60 minutes, skipped keys take no place in the input window, a refused or changed store is an unstored
 * try), idle pacing when nothing was sent, the 20 s bound on every signing and database call and the 30 s bound on
 * the whole signing step, the claim lasting longer than everything it covers, withTimeout never leaving a rejection
 * unhandled, and counts-only logs.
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
  ACCENT_UNSTORED_TTL_MS,
  createAccentAudioRuntime,
  isAllowedSignedUrl,
  storedFailureCode,
  type AccentAudioRuntimeOptions,
} from '../runtime.js';
import { SCORER_WALL_MS, type AccentScorer, type ScoreOutcome } from '../client.js';
import {
  ACCENT_CALL_TIMEOUT_MS, ACCENT_CLAIM_TTL_SECONDS, ACCENT_SIGN_BUDGET_MS, ACCENT_SKIP_KEYS_MAX, AccentCallTimeout,
  loadAccentInputs, withTimeout,
} from '../rpc.js';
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
  /** The input read leaves out the keys to skip, as the SQL does (default true). */
  honourSkip: boolean;
}

function world(partial: Partial<World> = {}): World {
  return {
    clock: 1_000_000, inputs: { truncated: false, rows: [] }, claims: {}, storeAnswers: {}, hang: new Set(), calls: [], scored: [],
    answers: [OK], scoreMs: 1_000,
    signs: [], signed: (k) => `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`, logs: [], busy: false,
    honourSkip: true, ...partial,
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
        if (fn === 'candidate_accent_audio_inputs') {
          if (w.inputsError) return { data: null, error: { code: 'XX000' } };
          const skip = new Set((args.p_skip_keys as string[] | undefined) ?? []);
          const rows = w.honourSkip ? w.inputs.rows.filter((r) => !skip.has((r as { recordings_key: string }).recordings_key)) : w.inputs.rows;
          return { data: { ...w.inputs, rows }, error: null };
        }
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

  it('a pass that sent nothing rests (idle pacing), even when the read was truncated', async () => {
    const w = world({ inputs: { truncated: true, rows: [1, 2].map((n) => inputRow(n)) }, claims: { [cand(1)]: 'held', [cand(2)]: 'not_due' } });
    const rt = ready(w);
    const start = w.clock;
    const out = await rt.tickOutcome();
    expect(out.counts.sent).toBe(0);
    expect(out.backlog).toBe(false);
    w.clock = start + ACCENT_REST_GAP_MS - 1;
    expect((await rt.tickOutcome()).skipped).toBe('too_soon');
    w.clock += 1;
    expect((await rt.tickOutcome()).skipped).toBeNull();
  });

  it('a pass whose only candidates fail to sign sent nothing: it rests', async () => {
    const w = world({ inputs: { truncated: true, rows: [inputRow(1)] } });
    w.signed = () => null;
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(out.counts).toMatchObject({ sent: 0, sign_failed: 1 });
    expect(out.backlog).toBe(false);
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
      p_candidate_id: cand(1), p_model_version: ACCENT_MODEL_VERSION, p_recordings_key: key(1), p_ttl_seconds: 600,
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
    // The key is sent as a key to skip, so the read leaves it out; nothing is claimed or sent.
    expect(out.counts).toMatchObject({ inputs: 0, claimed: 0, sent: 0 });
    expect(rpc(w, 'candidate_accent_audio_inputs').map((c) => c.args.p_skip_keys)).toEqual([undefined, undefined, undefined, [key(1)]]);
    expect(rpc(w, 'candidate_accent_claim')).toHaveLength(ACCENT_UNSTORED_TRIES);
    expect(w.scored).toHaveLength(ACCENT_UNSTORED_TRIES);
    expect(stores(w)).toEqual([]);
  });

  it('the backstop: a skipped key the read still returns is skipped before the claim', async () => {
    const w = world({
      inputs: { truncated: false, rows: [inputRow(1)] }, honourSkip: false,
      answers: [{ kind: 'failure', failure: 'connection', accepted: false }],
    });
    const rt = ready(w);
    for (let i = 0; i < ACCENT_UNSTORED_TRIES; i += 1) { await rt.tickOutcome(); w.clock += ACCENT_REST_GAP_MS; }
    expect((await rt.tickOutcome()).counts).toMatchObject({ skipped_repeat: 1, claimed: 0 });
  });

  it('skipped keys take no place in the window: the next candidate is reached', async () => {
    // The window is one candidate wide; candidate 1 always fails without a stored result.
    const w = world({
      inputs: { truncated: true, rows: [inputRow(1), inputRow(2)] },
      answers: [{ kind: 'failure', failure: 'connection', accepted: false }],
    });
    const rt = ready(w, {
      inputLimit: 1,
      client: {
        rpc: async (fn: string, args: Record<string, unknown>) => {
          w.calls.push({ fn, args });
          if (fn === 'candidate_accent_audio_inputs') {
            const skip = new Set((args.p_skip_keys as string[] | undefined) ?? []);
            const due = w.inputs.rows.filter((r) => !skip.has((r as { recordings_key: string }).recordings_key));
            return { data: { truncated: due.length > 1, rows: due.slice(0, 1) }, error: null };
          }
          if (fn === 'candidate_accent_claim') return { data: 'claimed', error: null };
          return { data: 'stored', error: null };
        },
      },
    });
    for (let i = 0; i < ACCENT_UNSTORED_TRIES; i += 1) { await rt.tickOutcome(); w.clock += ACCENT_REST_GAP_MS; }
    expect(w.scored.map((s) => s.key)).toEqual([key(1), key(1), key(1)]);
    w.answers = [OK];
    const out = await rt.tickOutcome();
    expect(w.scored.at(-1)!.key).toBe(key(2));
    expect(out.counts).toMatchObject({ claimed: 1, stored: 1 });
  });

  it('a key is forgotten 60 minutes after its last unstored try, then tried again', async () => {
    const w = world({
      inputs: { truncated: false, rows: [inputRow(1)] },
      answers: [{ kind: 'failure', failure: 'connection', accepted: false }],
    });
    const rt = ready(w);
    for (let i = 0; i < ACCENT_UNSTORED_TRIES; i += 1) { await rt.tickOutcome(); w.clock += ACCENT_REST_GAP_MS; }
    const lastTry = w.clock - ACCENT_REST_GAP_MS;
    expect((await rt.tickOutcome()).counts.claimed).toBe(0);
    w.clock = lastTry + ACCENT_UNSTORED_TTL_MS;
    const out = await rt.tickOutcome();
    expect(out.counts.claimed).toBe(1);
    expect(rpc(w, 'candidate_accent_audio_inputs').at(-1)!.args.p_skip_keys).toBeUndefined();
    expect(ACCENT_UNSTORED_TTL_MS).toBe(3_600_000);
  });

  it('a refused or changed store is an unstored try: it does not clear the count', async () => {
    for (const answer of ['refused', 'changed']) {
      const w = world({ inputs: { truncated: false, rows: [inputRow(1)] }, storeAnswers: { [cand(1)]: answer } });
      const rt = ready(w);
      for (let i = 0; i < ACCENT_UNSTORED_TRIES; i += 1) {
        expect((await rt.tickOutcome()).counts[answer as 'refused' | 'changed'], answer).toBe(1);
        w.clock += ACCENT_REST_GAP_MS;
      }
      expect((await rt.tickOutcome()).counts.claimed, answer).toBe(0);
      expect(w.scored, answer).toHaveLength(ACCENT_UNSTORED_TRIES);
    }
  });

  it('a new recordings key of the same candidate starts again; a stored result clears the count', async () => {
    const w = world({ inputs: { truncated: false, rows: [inputRow(1)] } });
    w.signed = () => null;
    const rt = ready(w);
    for (let i = 0; i < ACCENT_UNSTORED_TRIES; i += 1) { await rt.tickOutcome(); w.clock += ACCENT_REST_GAP_MS; }
    expect((await rt.tickOutcome()).counts).toMatchObject({ inputs: 0, claimed: 0 });
    w.clock += ACCENT_REST_GAP_MS;
    w.inputs = { truncated: false, rows: [{ ...inputRow(1), recordings_key: key(99) }] };
    w.signed = (k) => `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`;
    expect((await rt.tickOutcome()).counts).toMatchObject({ claimed: 1, stored: 1, skipped_repeat: 0 });
  });
});

describe('every signing and database call is bounded', () => {
  const stuck = { callTimeoutMs: 50 };

  it('the claim outlasts everything it covers: signing + one scorer request + the store + a margin', () => {
    const margin = 60_000;
    expect(ACCENT_CLAIM_TTL_SECONDS * 1000).toBeGreaterThan(ACCENT_SIGN_BUDGET_MS + SCORER_WALL_MS + ACCENT_CALL_TIMEOUT_MS + margin);
    expect([ACCENT_CLAIM_TTL_SECONDS, ACCENT_SIGN_BUDGET_MS, SCORER_WALL_MS, ACCENT_CALL_TIMEOUT_MS]).toEqual([600, 30_000, 270_000, 20_000]);
    // The SQL accepts 60..900 s.
    expect(ACCENT_CLAIM_TTL_SECONDS).toBeGreaterThanOrEqual(60);
    expect(ACCENT_CLAIM_TTL_SECONDS).toBeLessThanOrEqual(900);
  });

  it('the whole signing step is bounded in total: slow signs that each finish in time still end it, nothing sent', async () => {
    const w = world({ inputs: { truncated: false, rows: [inputRow(1, 6), inputRow(2)] } });
    let calls = 0;
    const rt = ready(w, {
      callTimeoutMs: 1_000,
      signBudgetMs: 80,
      sign: async (k) => {
        calls += 1;
        if (k.includes(att(2, 1))) return `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`;
        await new Promise((r) => setTimeout(r, 40));
        return `${STORAGE}/storage/v1/object/sign/${BUCKET}/${k}?token=t`;
      },
    });
    const out = await rt.tickOutcome();
    expect(out.counts).toMatchObject({ sign_failed: 1, stored: 1, sent: 1 });
    expect(w.scored.map((s) => s.key)).toEqual([key(2)]);
    // The step stopped early: not all six links of candidate 1 were minted.
    expect(calls).toBeLessThan(7);
  });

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

  it('a valid result line of any status is a success for the breaker, failed with the scorer\'s code included', async () => {
    const failedLine = (code: string): ScoreOutcome => ({
      kind: 'result', result: { status: 'failed', score: null, speechSeconds: null, calls: null, code: code as never },
    });
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3, 4, 5, 6, 7].map((n) => inputRow(n)) },
      answers: ['download_failed', 'decode_failed', 'too_large', 'too_long', 'mono_or_empty', 'download_failed', 'decode_failed']
        .map(failedLine),
    });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(w.scored).toHaveLength(7);
    expect(out.stopped).toBeNull();
    expect(out.counts).toMatchObject({ failed: 7, stored: 7, scorer_failures: 0 });
    expect(w.logs.some((l) => l.fields.error_type === 'accent_breaker_open')).toBe(false);
  });

  it('a valid result line between transport faults resets the count', async () => {
    const fail: ScoreOutcome = { kind: 'failure', failure: 'connection', accepted: false };
    const line: ScoreOutcome = { kind: 'result', result: { status: 'failed', score: null, speechSeconds: null, calls: null, code: 'download_failed' } };
    const w = world({
      inputs: { truncated: false, rows: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => inputRow(n)) },
      answers: [fail, fail, fail, fail, line, fail, fail, fail],
    });
    const rt = ready(w);
    const out = await rt.tickOutcome();
    expect(w.scored).toHaveLength(8);
    expect(out.stopped).toBeNull();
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

describe('withTimeout', () => {
  it('a call that rejects after the abort or the timeout never leaves an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const late = (ms: number) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('late')), ms));
      const aborted = new AbortController();
      aborted.abort();
      await expect(withTimeout(late(10), 1_000, aborted.signal)).rejects.toMatchObject({ why: 'aborted' });
      await expect(withTimeout(late(30), 5)).rejects.toBeInstanceOf(AccentCallTimeout);
      const during = new AbortController();
      const pending = withTimeout(late(30), 1_000, during.signal);
      during.abort();
      await expect(pending).rejects.toMatchObject({ why: 'aborted' });
      await new Promise((r) => setTimeout(r, 60));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('passes the answer or the call\'s own rejection through', async () => {
    await expect(withTimeout(Promise.resolve(7), 1_000)).resolves.toBe(7);
    await expect(withTimeout(Promise.reject(new Error('own')), 1_000)).rejects.toThrow('own');
  });
});

describe('loadAccentInputs: the keys to skip', () => {
  it('sent only when there are any, well formed, at most ACCENT_SKIP_KEYS_MAX', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const client = { rpc: async (_fn: string, args: Record<string, unknown>) => { seen.push(args); return { data: { truncated: false, rows: [] }, error: null }; } };
    await loadAccentInputs(client, ACCENT_MODEL_VERSION, 20);
    await loadAccentInputs(client, ACCENT_MODEL_VERSION, 20, [key(1), 'not a key', key(2)]);
    await loadAccentInputs(client, ACCENT_MODEL_VERSION, 20, Array.from({ length: 1_200 }, (_, i) => key(i + 1)));
    expect(seen[0]).toEqual({ p_model_version: ACCENT_MODEL_VERSION, p_limit: 20 });
    expect(seen[1]).toEqual({ p_model_version: ACCENT_MODEL_VERSION, p_limit: 20, p_skip_keys: [key(1), key(2)] });
    expect((seen[2]!.p_skip_keys as string[]).length).toBe(ACCENT_SKIP_KEYS_MAX);
    expect(ACCENT_SKIP_KEYS_MAX).toBe(1000);
  });
});
