/**
 * M044 A4: the API's client for the integrity watcher's job routes (lib/r1/meet/integrity/watch-client.ts,
 * the one watcher client shared with the S03 pre-wake): configuration (https base, 32+ character bearer,
 * a well-formed machine list), machine routing (`fly-force-instance-id` only for a
 * plain Fly id, and only one of R1_WATCH_MACHINE_IDS when set), closed error words, no redirect
 * followed, strict answers (contracts 4.4, 4.5, 4.6, 1.5 R20 and R23).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createR1WatchJobsClient,
  parseR1CaptureStatus,
  parseR1ComposeStatus,
  parseR1PostcallStatus,
  parseR1WatchUrl,
  r1WatchJobMachine,
  type R1WatchConfig,
  type R1WatchFetch,
} from '../lib/r1/meet/integrity/watch-client.js';

const SECRET = 's'.repeat(32);
const JOB = '7d000000-0000-4000-8000-0000000000f1';
const BOOKING = '7d000000-0000-4000-8000-000000000001';
const ENV = { R1_WATCH_URL: 'https://watch.example.test/', R1_WATCH_INBOUND_SECRET: SECRET };

function client(answer: { status: number; body?: unknown; throws?: boolean }, env: NodeJS.ProcessEnv = ENV) {
  const calls: Array<{ url: string; init: Parameters<R1WatchFetch>[1] }> = [];
  const doFetch: R1WatchFetch = vi.fn(async (url, init) => {
    calls.push({ url, init });
    if (answer.throws) throw new Error('ECONNREFUSED https://watch.example.test secret');
    return { status: answer.status, text: async () => (answer.body === undefined ? '' : JSON.stringify(answer.body)) };
  });
  return { c: createR1WatchJobsClient({ env: () => env, fetch: doFetch }), calls };
}

const composeDone = { status: 'done', content: 'composite_source', bytes: 2048, sha256: 'a'.repeat(64), duration_ms: 1_200_000,
  width: 1280, height: 720, parts: [{ n: 1, etag: '"e1"' }], error: null };
const postcallDone = { status: 'done', coverage: { video_s: 1440, audio_s: 1438, eyes_small_frames: 4 }, offset_file_ms: -120,
  offset_file_confidence: 'good', offset_audio_ms: 35, offset_audio_confidence: 'low', source: 'file', error: null };

describe('configuration', () => {
  it('the base URL is https without credentials, path, query or fragment; a trailing slash is dropped (the one validator, S03)', () => {
    expect(parseR1WatchUrl('https://watch.example.test/')).toMatchObject({ ok: true, httpsBase: 'https://watch.example.test' });
    for (const bad of ['http://watch.example.test', 'https://u:p@watch.example.test', 'https://watch.example.test/?x=1',
      'https://watch.example.test/base', 'not a url'])
      expect(parseR1WatchUrl(bad)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseR1WatchUrl('')).toEqual({ ok: false, reason: 'unset' });
  });

  it('unconfigured (no URL, or a bearer under 32 characters): nothing is sent', async () => {
    for (const env of [{ R1_WATCH_INBOUND_SECRET: SECRET }, { ...ENV, R1_WATCH_INBOUND_SECRET: 'short' },
      { ...ENV, R1_WATCH_URL: 'https://watch.example.test/base' }, { ...ENV, R1_WATCH_MACHINE_IDS: 'B!' }]) {
      const { c, calls } = client({ status: 200 }, env);
      expect(c.configured()).toBe(false);
      expect(c.machines()).toEqual([]);
      expect(await c.composeStatus(JOB, null)).toEqual({ ok: false, error: 'unconfigured' });
      expect(calls).toEqual([]);
    }
  });

  it('a machine id is sent only when it is a plain Fly id, and one of R1_WATCH_MACHINE_IDS when set', () => {
    const config = (machineIds: readonly string[]): R1WatchConfig => ({ httpsBase: 'https://watch.example.test', secret: SECRET, machineIds });
    expect(r1WatchJobMachine(config([]), '3d8d9e1c5e7089')).toBe('3d8d9e1c5e7089');
    expect(r1WatchJobMachine(config([]), 'x;y')).toBeNull();
    expect(r1WatchJobMachine(config(['aa1111', 'bb2222']), 'bb2222')).toBe('bb2222');
    expect(r1WatchJobMachine(config(['aa1111']), 'cc3333')).toBeNull();
    expect(r1WatchJobMachine(config(['aa1111']), null)).toBeNull();
  });

  it('the machines to address: each listed id (the one parser of R1_WATCH_MACHINE_IDS), or the base URL once', () => {
    expect(client({ status: 200 }).c.machines()).toEqual([null]);
    expect(client({ status: 200 }, { ...ENV, R1_WATCH_MACHINE_IDS: ' 3d8d9e1c5e7089, 9080e6f3a12d87,3d8d9e1c5e7089 ' }).c.machines())
      .toEqual(['3d8d9e1c5e7089', '9080e6f3a12d87']);
  });

  it('an unlisted machine is not forced: the call goes through Fly\'s proxy', async () => {
    const { c, calls } = client({ status: 202 }, { ...ENV, R1_WATCH_MACHINE_IDS: '3d8d9e1c5e7089' });
    expect(await c.startCompose({} as never, '9080e6f3a12d87')).toEqual({ ok: true, value: null });
    expect(calls[0]!.init.headers['fly-force-instance-id']).toBeUndefined();
  });

  it('a secret with a control character inside (review 552 N2): not configured, nothing sent, ONE alert per bad spell', async () => {
    const env: NodeJS.ProcessEnv = { ...ENV, R1_WATCH_INBOUND_SECRET: `${SECRET.slice(0, 10)}\r\n${SECRET.slice(10)}` };
    const alerts: string[] = [];
    const doFetch = vi.fn(async () => ({ status: 202, text: async () => '' }));
    const c = createR1WatchJobsClient({ env: () => env, fetch: doFetch, onSecretInvalid: () => { alerts.push('r1_watch_secret_invalid'); } });
    expect(c.configured()).toBe(false);
    expect(c.machines()).toEqual([]);
    expect(await c.startCompose({} as never, null)).toEqual({ ok: false, error: 'unconfigured' });
    expect(c.configured()).toBe(false);
    expect(doFetch).not.toHaveBeenCalled();
    expect(alerts).toEqual(['r1_watch_secret_invalid']);
    // Fixed (a trailing newline is only trimmed): configured again; broken again later: one more alert.
    env.R1_WATCH_INBOUND_SECRET = `${SECRET}\n`;
    expect(c.configured()).toBe(true);
    env.R1_WATCH_INBOUND_SECRET = `${SECRET}\u0007`;
    expect(c.configured()).toBe(false);
    expect(c.configured()).toBe(false);
    expect(alerts).toEqual(['r1_watch_secret_invalid', 'r1_watch_secret_invalid']);
    // Unset is silent (every switch off).
    delete env.R1_WATCH_INBOUND_SECRET;
    expect(c.configured()).toBe(false);
    expect(alerts).toHaveLength(2);
  });

  it('an endless answer is read in chunks and dropped past 64 KiB, never buffered whole (review 552 N3)', async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(16 * 1024).fill(0x20)); },
      cancel() { cancelled = true; },
    });
    const c = createR1WatchJobsClient({ env: () => ENV, fetch: async () => ({
      status: 200, body: endless, text: async () => { throw new Error('the whole answer was buffered'); },
    }) });
    expect(await c.composeStatus(JOB, null)).toEqual({ ok: false, error: 'malformed' });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(8);
  });

  it('a streamed answer within the bound is read as JSON', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(composeDone));
    const c = createR1WatchJobsClient({ env: () => ENV, fetch: async () => ({
      status: 200, body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes.slice(0, 7)); controller.enqueue(bytes.slice(7)); controller.close(); } }),
      text: async () => { throw new Error('the body stream is the one read'); },
    }) });
    expect(await c.composeStatus(JOB, null)).toEqual({ ok: true, value: parseR1ComposeStatus(composeDone) });
  });

  it('an answer over 64 KiB, or not JSON, is `malformed`; a timeout is `timeout`', async () => {
    const big = createR1WatchJobsClient({ env: () => ENV, fetch: async () => ({ status: 200, text: async () => `"${'x'.repeat(70_000)}"` }) });
    expect(await big.composeStatus(JOB, null)).toEqual({ ok: false, error: 'malformed' });
    const notJson = createR1WatchJobsClient({ env: () => ENV, fetch: async () => ({ status: 200, text: async () => '<html>' }) });
    expect(await notJson.composeStatus(JOB, null)).toEqual({ ok: false, error: 'malformed' });
    const hung = createR1WatchJobsClient({ env: () => ENV, timeoutMs: 20,
      fetch: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    expect(await hung.composeStatus(JOB, null)).toEqual({ ok: false, error: 'timeout' });
  });
});

describe('calls', () => {
  it('the bearer, JSON, the machine header, no redirect followed, the exact paths', async () => {
    const { c, calls } = client({ status: 202, body: { job_id: JOB } });
    expect(await c.startPostcall({ job_id: JOB } as never, '3d8d9e1c5e7089')).toEqual({ ok: true, value: null });
    expect(calls[0]!.url).toBe('https://watch.example.test/v1/postcall');
    expect(calls[0]!.init).toMatchObject({ method: 'POST', redirect: 'manual',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json', 'fly-force-instance-id': '3d8d9e1c5e7089' } });
    await c.composeStatus(JOB, null);
    expect(calls[1]!.url).toBe(`https://watch.example.test/v1/compose/${JOB}`);
    expect(calls[1]!.init.headers['fly-force-instance-id']).toBeUndefined();
    await c.captureStatus(BOOKING, null);
    expect(calls[2]!.url).toBe(`https://watch.example.test/v1/capture/${BOOKING}`);
  });

  it('closed error words: redirect, not_found, 4xx, 5xx, unreachable; never the cause text', async () => {
    expect(await client({ status: 302 }).c.startCompose({} as never, null)).toEqual({ ok: false, error: 'redirect' });
    expect(await client({ status: 404 }).c.composeStatus(JOB, null)).toEqual({ ok: false, error: 'not_found' });
    expect(await client({ status: 409 }).c.startCompose({} as never, null)).toEqual({ ok: false, error: 'http_4xx' });
    expect(await client({ status: 503 }).c.startCompose({} as never, null)).toEqual({ ok: false, error: 'http_5xx' });
    const down = await client({ status: 0, throws: true }).c.startCompose({} as never, null);
    expect(down).toEqual({ ok: false, error: 'unreachable' });
    expect(JSON.stringify(down)).not.toContain('secret');
  });

  it('a malformed answer or a bad id is `malformed`', async () => {
    expect(await client({ status: 200, body: { status: 'done' } }).c.composeStatus(JOB, null)).toEqual({ ok: false, error: 'malformed' });
    expect(await client({ status: 200, body: { status: 'done' } }).c.composeStatus('../x', null)).toEqual({ ok: false, error: 'malformed' });
    expect(await client({ status: 200, body: { deleted: false } }).c.deleteCapture(BOOKING, null)).toEqual({ ok: false, error: 'malformed' });
    expect(await client({ status: 200, body: { deleted: true } }).c.deleteCapture(BOOKING, null)).toEqual({ ok: true, value: null });
  });
});

describe('answers (strict)', () => {
  it('compose: running carries no facts; done carries every fact and the ordered part etags', () => {
    expect(parseR1ComposeStatus({ status: 'running', error: null })).toEqual({ status: 'running', error: null, result: null });
    expect(parseR1ComposeStatus(composeDone)?.result).toMatchObject({ content: 'composite_source', bytes: 2048, parts: [{ n: 1, etag: '"e1"' }] });
    expect(parseR1ComposeStatus({ ...composeDone, content: 'mixed' })).toBeNull();
    expect(parseR1ComposeStatus({ ...composeDone, parts: [{ n: 2, etag: 'x' }] })).toBeNull();
    expect(parseR1ComposeStatus({ ...composeDone, sha256: 'xyz' })).toBeNull();
    expect(parseR1ComposeStatus({ status: 'failed', error: 'Capture is short' })).toBeNull();
  });

  it('post-call (R20): both offsets, their confidences and the source', () => {
    expect(parseR1PostcallStatus(postcallDone)?.result).toEqual({
      coverage: { videoS: 1440, audioS: 1438, eyesSmallFrames: 4 }, offsetFileMs: -120, offsetFileConfidence: 'good',
      offsetAudioMs: 35, offsetAudioConfidence: 'low', source: 'file' });
    expect(parseR1PostcallStatus({ ...postcallDone, source: 'mixed' })).toBeNull();
    expect(parseR1PostcallStatus({ ...postcallDone, offset_audio_ms: undefined })).toBeNull();
    expect(parseR1PostcallStatus({ status: 'queued', error: null })?.result).toBeNull();
  });

  it('capture (R23)', () => {
    expect(parseR1CaptureStatus({ held: true, live: false, webcam_s: 1400, share_s: 30, complete: true, machine: '3d8d9e1c5e7089' }))
      .toEqual({ held: true, live: false, webcamS: 1400, shareS: 30, complete: true, machine: '3d8d9e1c5e7089' });
    expect(parseR1CaptureStatus({ held: 'yes', live: false, webcam_s: 0, share_s: 0, complete: false })).toBeNull();
    expect(parseR1CaptureStatus({ held: false, live: false, webcam_s: 0, share_s: 0, complete: false, machine: 'a b' })?.machine).toBeNull();
  });
});
