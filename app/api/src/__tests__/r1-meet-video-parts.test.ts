/**
 * The Meet video copy (lib/r1/recording/meet-video.ts) against R2's multipart rule: every part except
 * the last must be EXACTLY the same size. The download here yields irregular chunk sizes (not divisors
 * of the part size), generated lazily so no test holds the source file, and the real 16 MiB
 * R1_MEET_VIDEO_PART_BYTES is used. The in-memory store enforces the uniform-part rule on complete.
 * Also: which storage step failed is logged with closed words only.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { R1_MEET_VIDEO_PART_BYTES, runR1MeetVideoFetch } from '../lib/r1/recording/meet-video.js';
import { R1StoreError } from '../lib/r1/recording/store.js';
import { BOT, RECALL_URL, ROUND, SESSION, createMeetVideoWorld } from './support/r1-meet-video-world.js';
import { box, mvhd, tkhd } from './support/r1-mp4-fixture.js';

const KEY = `r1/${ROUND}/${SESSION}/meet-video.mp4`;
const PART = R1_MEET_VIDEO_PART_BYTES;
/** Irregular network chunk sizes: none divides 16 MiB evenly as a run. */
const CHUNKS = [65_536, 65_536, 1_000, 65_536, 77_777, 3, 65_536, 131_071, 65_536, 12_289];

type World = ReturnType<typeof createMeetVideoWorld>;

/**
 * A lazily generated MP4 of exactly `total` bytes (ftyp, mdat, moov at the end), yielded in the
 * irregular CHUNKS. Every chunk is a fresh buffer; the hash of what was yielded is kept as the source's.
 */
function lazyMp4(total: number) {
  const head = Buffer.concat([box('ftyp', Buffer.from('isom0000isomiso2', 'latin1')), Buffer.alloc(8)]);
  const moov = box('moov', Buffer.concat([mvhd(1000, 1_200_000), box('trak', tkhd(1280, 720))]));
  const mdatPayload = total - head.length - moov.length;
  if (mdatPayload < 0) throw new RangeError('total too small');
  head.writeUInt32BE(8 + mdatPayload, head.length - 8);
  head.write('mdat', head.length - 4, 'latin1');
  const tailAt = total - moov.length;
  const source = createHash('sha256');
  const seen = { bytes: 0, sha256: '' };
  async function* body(): AsyncIterable<Uint8Array> {
    let pos = 0;
    for (let i = 0; pos < total; i += 1) {
      const n = Math.min(CHUNKS[i % CHUNKS.length]!, total - pos);
      const chunk = Buffer.allocUnsafe(n);
      for (let j = 0; j < n; j += 1) {
        const p = pos + j;
        chunk[j] = p < head.length ? head[p]! : p >= tailAt ? moov[p - tailAt]! : (p * 131 + (p >>> 11)) & 0xff;
      }
      pos += n;
      source.update(chunk);
      seen.bytes += n;
      if (pos === total) seen.sha256 = source.digest('hex');
      yield chunk;
    }
  }
  return { body, seen };
}

/** Point the world's download at a lazy MP4 and record every part size the lane uploads. */
function arrange(w: World, total: number) {
  const mp4 = lazyMp4(total);
  w.deps = { ...w.deps, download: async () => ({ status: 200, contentLength: total, body: mp4.body() }) };
  const parts: number[] = [];
  const uploadPart = w.r2.uploadPart.bind(w.r2);
  w.r2.uploadPart = async (key, id, n, body) => {
    expect(n).toBe(parts.length + 1);
    parts.push(body.byteLength);
    return uploadPart(key, id, n, body);
  };
  return { seen: mp4.seen, parts };
}

describe('every part but the last is exactly R1_MEET_VIDEO_PART_BYTES (R2 rejects unequal parts)', () => {
  it.each([
    ['more than two full parts plus a remainder, in irregular chunks', 2 * PART + 777_777, 3],
    ['an exact multiple of the part size: no zero-length trailing part', 3 * PART, 3],
    ['smaller than one part: one part', 5 * 1024 * 1024 + 12_345, 1],
    ['exactly one part: one part', PART, 1],
  ])('%s', async (_label, total, partCount) => {
    const w = createMeetVideoWorld();
    const { seen, parts } = arrange(w, total);
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(parts).toHaveLength(partCount);
    for (const size of parts.slice(0, -1)) expect(size).toBe(PART);
    const last = parts[parts.length - 1]!;
    expect(last).toBeGreaterThanOrEqual(1);
    expect(last).toBeLessThanOrEqual(PART);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
    expect(seen.bytes).toBe(total);
    const stored = w.r2.getBytes(KEY);
    expect(stored.length).toBe(total);
    expect(createHash('sha256').update(stored).digest('hex')).toBe(seen.sha256);
    expect(w.row).toMatchObject({ status: 'ready', bytes: total, sha256: seen.sha256, duration_ms: 1_200_000, width: 1280, height: 720, upload_id: null });
    expect(w.r2.openUploadIds()).toEqual([]);
  }, 60_000);
});

describe('a storage failure says which step failed, in closed words only', () => {
  const storageLines = (w: World) => w.logs.filter((l) => l.meta.error_category === 'r1_meet_video_storage_failed');
  const noSecrets = (w: World) => {
    for (const secret of [RECALL_URL, KEY, SESSION, BOT, 'mem-upload', 'ik-r1-recordings', 'provider says']) {
      expect(JSON.stringify(w.logs)).not.toContain(secret);
    }
  };
  const small = (w: World) => arrange(w, 3 * 1024 * 1024);
  const big = (w: World) => arrange(w, PART + 4096);

  it('create fails: storage_unavailable, one line create_<code>', async () => {
    const w = createMeetVideoWorld();
    small(w);
    w.r2.failNext('createMultipart', 'access_denied');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'storage_unavailable' });
    expect(storageLines(w)).toEqual([{ level: 'warn', meta: { error_category: 'r1_meet_video_storage_failed', error_type: 'create_access_denied' } }]);
    noSecrets(w);
  });
  it('a part upload fails: copy_interrupted as before, the upload aborted, one line part_<code>_<status>', async () => {
    const w = createMeetVideoWorld();
    big(w);
    w.r2.uploadPart = async () => { throw new R1StoreError('unavailable', 503); };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'copy_interrupted' });
    expect(storageLines(w)).toEqual([{ level: 'warn', meta: { error_category: 'r1_meet_video_storage_failed', error_type: 'part_unavailable_503' } }]);
    expect(w.r2.openUploadIds()).toEqual([]);
    expect(w.row.status).toBe('awaiting');
    noSecrets(w);
  });
  it('a download stream break is copy_interrupted with NO storage line', async () => {
    const w = createMeetVideoWorld();
    w.deps = { ...w.deps, download: async () => ({ status: 200, contentLength: null, body: (async function* () {
      yield Buffer.concat([box('ftyp', Buffer.from('isom0000isomiso2', 'latin1')), Buffer.alloc(64)]);
      throw new Error('reset');
    })() }) };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'copy_interrupted' });
    expect(storageLines(w)).toEqual([]);
    expect(w.r2.openUploadIds()).toEqual([]);
  });
  it('complete fails: storage_unavailable, the upload aborted, one line complete_<code>_<status>', async () => {
    const w = createMeetVideoWorld();
    big(w);
    w.r2.completeMultipart = async () => { throw new R1StoreError('invalid_request', 400); };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'storage_unavailable' });
    expect(storageLines(w)).toEqual([{ level: 'warn', meta: { error_category: 'r1_meet_video_storage_failed', error_type: 'complete_invalid_request_400' } }]);
    expect(w.r2.openUploadIds()).toEqual([]);
    noSecrets(w);
  });
  it('head fails after a good complete: storage_unavailable, one line head_<code>', async () => {
    const w = createMeetVideoWorld();
    small(w);
    w.r2.failNext('head', 'unavailable');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'storage_unavailable' });
    expect(storageLines(w)).toEqual([{ level: 'warn', meta: { error_category: 'r1_meet_video_storage_failed', error_type: 'head_unavailable' } }]);
    expect(w.row.status).toBe('awaiting');
  });
  it('anything that is not a store error logs as unknown, never its text', async () => {
    const w = createMeetVideoWorld();
    small(w);
    w.r2.completeMultipart = async () => { throw new Error(`provider says ${KEY}`); };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'storage_unavailable' });
    expect(storageLines(w)).toEqual([{ level: 'warn', meta: { error_category: 'r1_meet_video_storage_failed', error_type: 'complete_unknown' } }]);
    noSecrets(w);
  });
});
