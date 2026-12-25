/**
 * M064 independent tests (WP-T1): the clip probe, `createCallbackAudio`
 * (`integrations/plivo-callback/audio.ts`).
 *
 * Written blind from design-v4 §5.6 and §5.7:
 *   - a clip is usable when the base URL is set AND a background HEAD probe
 *     (AbortSignal timeout 2000 ms, status 200, content-type starting
 *     `audio/`) succeeded within 10 minutes;
 *   - probes run at first use and every 10 minutes per process, never awaited
 *     by a request; until then Speak;
 *   - baseUrl '' -> never usable, no fetch.
 * The content-type test is mandatory: the web host answers unknown paths
 * `200 text/html`.
 *
 * Amendment S5: before a probe result exists usable() is false; the first use
 * of any key starts one HEAD per clip; results are kept per key; these tests
 * assert no fetch-call counts.
 *
 * AC-B31 (probe failing -> Speak; probe ok -> Play; a request never waits for
 * a probe). Fake timers and an injected clock; no network.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createCallbackAudio, type CallbackClipKey } from '../integrations/plivo-callback/audio.js';

const AUDIO_BASE = 'https://web.example.test/phone-callback';
const FILE: Record<CallbackClipKey, string> = {
  greet_open: 'cb-greet-open-v1.wav',
  greet_closed: 'cb-greet-closed-v1.wav',
  press1: 'cb-press1-v1.wav',
  confirm9: 'cb-confirm9-v1.wav',
  optout_done: 'cb-optout-done-v1.wav',
  goodbye: 'cb-goodbye-v1.wav',
};
const KEYS = Object.keys(FILE) as CallbackClipKey[];
const T0 = new Date('2026-12-26T05:00:00.000Z').getTime();
const TEN_MIN = 600_000;

type Answer = { status: number; type: string | null } | 'reject' | 'hang';

interface FakeFetch {
  fetchImpl: typeof fetch;
  calls: { url: string; init: RequestInit | undefined }[];
  callsFor(file: string): number;
  /** Answer for each URL (by file name); default for unknown files. */
  set(file: string | '*', a: Answer): void;
}

function fakeFetch(defaultAnswer: Answer = { status: 200, type: 'audio/wav' }): FakeFetch {
  const answers = new Map<string, Answer>();
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const impl = vi.fn((input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as Request).url);
    calls.push({ url, init });
    const file = url.slice(url.lastIndexOf('/') + 1);
    const a = answers.get(file) ?? answers.get('*') ?? defaultAnswer;
    if (a === 'hang') return new Promise<Response>(() => {});
    if (a === 'reject') return Promise.reject(new Error('network down'));
    const headers: Record<string, string> = {};
    if (a.type !== null) headers['content-type'] = a.type;
    return Promise.resolve(new Response(null, { status: a.status, headers }));
  });
  return {
    fetchImpl: impl as unknown as typeof fetch,
    calls,
    callsFor: (file) => calls.filter((c) => c.url.endsWith(`/${file}`)).length,
    set: (file, a) => {
      answers.set(file, a);
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** Touch every clip once (first use), then let the probes settle. */
async function warm(audio: { usable(k: CallbackClipKey): boolean }): Promise<void> {
  for (const k of KEYS) audio.usable(k);
  await flush();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('M064 audio: no base URL', () => {
  it('baseUrl "" is never usable and never fetches, even after 20 minutes', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch();
    const audio = createCallbackAudio({ baseUrl: '', fetchImpl: f.fetchImpl, clock: () => Date.now() });
    for (const k of KEYS) expect(audio.usable(k), k).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * TEN_MIN + 1);
    for (const k of KEYS) expect(audio.usable(k), k).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
});

describe('M064 audio: the probe', () => {
  it('before a probe result exists the answer is Speak, synchronously (the request never waits)', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch('hang');
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    const first = audio.usable('greet_open');
    expect(typeof first).toBe('boolean');
    expect(first).toBe(false);
    await flush();
    // A probe that never settles never makes a clip usable.
    expect(audio.usable('greet_open')).toBe(false);
  });

  it('probes are HEAD requests to <base>/<file> with an abort signal', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch();
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    const allowed = new Set(KEYS.map((k) => `${AUDIO_BASE}/${FILE[k]}`));
    for (const c of f.calls) {
      expect(allowed.has(c.url), c.url).toBe(true);
      expect(String(c.init?.method ?? '').toUpperCase()).toBe('HEAD');
      expect(c.init?.signal).toBeInstanceOf(AbortSignal);
    }
    for (const k of KEYS) {
      expect(f.calls.some((c) => c.url === `${AUDIO_BASE}/${FILE[k]}`), k).toBe(true);
    }
  });

  it('200 + audio/wav: usable after the probe settles', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch({ status: 200, type: 'audio/wav' });
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    for (const k of KEYS) expect(audio.usable(k), k).toBe(true);
  });

  it('content-type with parameters (audio/x-wav; codec) still counts as audio', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch({ status: 200, type: 'audio/x-wav; codecs=1' });
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    expect(audio.usable('goodbye')).toBe(true);
  });

  it('the single-page-app fallback (200 text/html) is NOT usable: the content-type test is mandatory', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch({ status: 200, type: 'text/html; charset=utf-8' });
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    for (const k of KEYS) expect(audio.usable(k), k).toBe(false);
  });

  it('wrong status, missing type, other types, a rejected fetch: not usable', async () => {
    const cases: Answer[] = [
      { status: 404, type: 'audio/wav' },
      { status: 500, type: 'audio/wav' },
      { status: 204, type: 'audio/wav' },
      { status: 301, type: 'audio/wav' },
      { status: 200, type: null },
      { status: 200, type: 'image/png' },
      { status: 200, type: 'application/octet-stream' },
      { status: 200, type: 'text/plain; x=audio/wav' },
      'reject',
    ];
    for (const a of cases) {
      vi.useFakeTimers({ now: T0 });
      const f = fakeFetch(a);
      const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
      await warm(audio);
      expect(audio.usable('greet_open'), JSON.stringify(a)).toBe(false);
      vi.useRealTimers();
    }
  });

  it('each clip has its own verdict: one missing file speaks while the others play', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch({ status: 200, type: 'audio/wav' });
    f.set(FILE.press1, { status: 200, type: 'text/html' });
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    expect(audio.usable('press1')).toBe(false);
    for (const k of KEYS.filter((x) => x !== 'press1')) expect(audio.usable(k), k).toBe(true);
  });

  it('repeated use while the probes are in flight answers Speak every time and never throws', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch('hang');
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    for (let i = 0; i < 25; i += 1) expect(audio.usable('goodbye')).toBe(false);
    await flush();
    for (let i = 0; i < 25; i += 1) expect(audio.usable('goodbye')).toBe(false);
  });

  it('a successful probe keeps the clip usable for just under 10 minutes', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch();
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    await vi.advanceTimersByTimeAsync(TEN_MIN - 1);
    for (let i = 0; i < 10; i += 1) expect(audio.usable('goodbye')).toBe(true);
  });
});

describe('M064 audio: the 10-minute rule', () => {
  it('a success older than 10 minutes no longer counts; the next probe decides', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch({ status: 200, type: 'audio/wav' });
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    expect(audio.usable('greet_open')).toBe(true);

    // The clip disappears from the host (the SPA fallback answers instead).
    f.set('*', { status: 200, type: 'text/html' });
    await vi.advanceTimersByTimeAsync(TEN_MIN + 1);
    audio.usable('greet_open');
    await flush();
    expect(audio.usable('greet_open')).toBe(false);

    // It comes back: a later probe makes it usable again.
    f.set('*', { status: 200, type: 'audio/wav' });
    await vi.advanceTimersByTimeAsync(TEN_MIN + 1);
    audio.usable('greet_open');
    await flush();
    expect(audio.usable('greet_open')).toBe(true);
  });

  it('a re-probe that hangs: the old success expires at 10 minutes (no stale Play)', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch({ status: 200, type: 'audio/wav' });
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    expect(audio.usable('goodbye')).toBe(true);
    f.set('*', 'hang');
    await vi.advanceTimersByTimeAsync(TEN_MIN + 1);
    audio.usable('goodbye');
    await flush();
    expect(audio.usable('goodbye')).toBe(false);
  });

  it('a re-probe that fails (fetch rejects): Speak, and the call never throws', async () => {
    vi.useFakeTimers({ now: T0 });
    const f = fakeFetch({ status: 200, type: 'audio/wav' });
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: f.fetchImpl, clock: () => Date.now() });
    await warm(audio);
    f.set('*', 'reject');
    await vi.advanceTimersByTimeAsync(TEN_MIN + 1);
    expect(() => audio.usable('confirm9')).not.toThrow();
    await flush();
    expect(audio.usable('confirm9')).toBe(false);
  });

  it('a fetch implementation that throws synchronously never escapes usable()', async () => {
    vi.useFakeTimers({ now: T0 });
    const throwing = (() => {
      throw new Error('boom');
    }) as unknown as typeof fetch;
    const audio = createCallbackAudio({ baseUrl: AUDIO_BASE, fetchImpl: throwing, clock: () => Date.now() });
    expect(() => audio.usable('goodbye')).not.toThrow();
    await flush();
    expect(audio.usable('goodbye')).toBe(false);
  });
});
