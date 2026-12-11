/**
 * M044 A4: the API's client for the integrity watcher's job routes (lib/r1/meet/integrity/watch-jobs-client.ts):
 * configuration (https base, 32+ character bearer), machine routing (`fly-force-instance-id` only for a
 * plain Fly id, and only one of R1_WATCH_MACHINE_IDS when set), closed error words, no redirect
 * followed, strict answers (contracts 4.4, 4.5, 4.6, 1.5 R20 and R23).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createR1WatchJobsClient,
  parseR1CaptureStatus,
  parseR1ComposeStatus,
  parseR1PostcallStatus,
  r1WatchBaseUrl,
  r1WatchMachine,
  type R1WatchFetch,
} from '../lib/r1/meet/integrity/watch-jobs-client.js';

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
  it('the base URL is https without credentials, query or fragment; a trailing slash is dropped', () => {
    expect(r1WatchBaseUrl({ R1_WATCH_URL: 'https://watch.example.test/' })).toBe('https://watch.example.test');
    for (const bad of ['http://watch.example.test', 'https://u:p@watch.example.test', 'https://watch.example.test/?x=1', 'not a url', ''])
      expect(r1WatchBaseUrl({ R1_WATCH_URL: bad })).toBeNull();
  });

  it('unconfigured (no URL, or a bearer under 32 characters): nothing is sent', async () => {
    for (const env of [{ R1_WATCH_INBOUND_SECRET: SECRET }, { ...ENV, R1_WATCH_INBOUND_SECRET: 'short' }]) {
      const { c, calls } = client({ status: 200 }, env);
      expect(c.configured()).toBe(false);
      expect(await c.composeStatus(JOB, null)).toEqual({ ok: false, error: 'unconfigured' });
      expect(calls).toEqual([]);
    }
  });

  it('a machine id is sent only when it is a plain Fly id, and one of R1_WATCH_MACHINE_IDS when set', () => {
    expect(r1WatchMachine({}, '3d8d9e1c5e7089')).toBe('3d8d9e1c5e7089');
    expect(r1WatchMachine({}, 'x;y')).toBeNull();
    expect(r1WatchMachine({ R1_WATCH_MACHINE_IDS: 'aa11, bb22' }, 'bb22')).toBe('bb22');
    expect(r1WatchMachine({ R1_WATCH_MACHINE_IDS: 'aa11' }, 'cc33')).toBeNull();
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
