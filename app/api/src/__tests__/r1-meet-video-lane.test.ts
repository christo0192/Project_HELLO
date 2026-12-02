/**
 * The Meet video lane (lib/r1/recording/meet-video.ts) over an offline world: the copy into R2 with
 * bounded memory, the verified row, the Recall-side delete, every wait and failure, and the sweep.
 */
import { describe, expect, it } from 'vitest';
import { RecallError } from '../integrations/recall/errors.js';
import {
  R1_MEET_VIDEO_MAX_BYTES, R1_MEET_VIDEO_PART_BYTES, runR1MeetVideoFetch, sweepR1MeetVideos,
} from '../lib/r1/recording/meet-video.js';
import { BOT, RECALL_URL, ROUND, SESSION, createMeetVideoWorld } from './support/r1-meet-video-world.js';
import { syntheticMp4 } from './support/r1-mp4-fixture.js';
import { purgePrefix } from '../lib/r1/recording/erase.js';

const KEY = `r1/${ROUND}/${SESSION}/meet-video.mp4`;
const metas = (w: ReturnType<typeof createMeetVideoWorld>) => w.logs.map((l) => l.meta);

describe('the copy', () => {
  it('streams the MP4 into R2 part by part, verifies it, records its facts, then deletes it at Recall', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(40 * 1024 * 1024, { width: 1280, height: 720, seconds: 1195 });
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    const stored = await w.r2.head(KEY);
    expect(stored?.bytes).toBe(w.download.bytes.length);
    expect(w.row).toMatchObject({ status: 'ready', key: KEY, bucket: 'ik-r1-recordings', bytes: w.download.bytes.length,
      content_type: 'video/mp4', duration_ms: 1_195_000, width: 1280, height: 720, upload_id: null });
    expect(w.row.recall_media_deleted_at).not.toBeNull();
    expect(w.recallCalls).toEqual([`get:${BOT}`, `delete:${BOT}`]);
    expect(metas(w)).toEqual([
      { error_category: 'r1_meet_video_stored', error_type: 'size_lt50mb_dur_10to30m_dim_720p' },
      { error_category: 'r1_meet_video_recall_deleted', error_type: 'ready' },
    ]);
    // Closed words only: no URL, key, id or upload id in any line.
    for (const secret of [RECALL_URL, KEY, SESSION, BOT, 'mem-upload']) expect(JSON.stringify(w.logs)).not.toContain(secret);
  });
  it('memory stays bounded: at most one part (16 MiB) plus one chunk is held, whatever the file size', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(70 * 1024 * 1024);
    let peak = 0;
    const uploadPart = w.r2.uploadPart.bind(w.r2);
    w.r2.uploadPart = async (key, id, n, body) => { peak = Math.max(peak, body.byteLength); return uploadPart(key, id, n, body); };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(peak).toBeGreaterThanOrEqual(R1_MEET_VIDEO_PART_BYTES);
    expect(peak).toBeLessThan(R1_MEET_VIDEO_PART_BYTES + w.download.chunk + 1);
  });
  it('a file over 2 GiB (declared) is never copied: failed too_large', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(1024);
    w.deps = { ...w.deps, download: async () => ({ status: 200, contentLength: R1_MEET_VIDEO_MAX_BYTES + 1, body: (async function* () { yield new Uint8Array(1); })() }) };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'failed_too_large' });
    expect(w.row.status).toBe('failed');
  });
  it('a stream that is not an MP4 is not stored', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = Buffer.alloc(6 * 1024 * 1024, 1);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('failed_not_mp4');
    expect(await w.r2.head(KEY)).toBeNull();
  });
  it('a download cut mid-stream aborts the upload and waits; the next run stores it', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(30 * 1024 * 1024);
    w.download.fail = true;
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'copy_interrupted' });
    expect(w.row.status).toBe('awaiting');
    expect(w.r2.openUploadIds()).toEqual([]);
    w.download.fail = false;
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
  });
  it('an expired link (403) is asked for again in the same run', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(1024);
    w.download.statusScript = [403];
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.recallCalls.filter((c) => c.startsWith('get:'))).toHaveLength(2);
  });
});

describe('waits and closed endings', () => {
  it('the call is still live: wait, nothing read at Recall', async () => {
    const w = createMeetVideoWorld();
    w.state.booking = 'in_call';
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'call_live' });
    expect(w.recallCalls).toEqual([]);
  });
  it('Recall is still processing: wait; past 6 h: failed recall_not_ready', async () => {
    const w = createMeetVideoWorld();
    w.mediaScript.push({ id: BOT, recordingCount: 1, recordingStartedAt: null, mixedVideo: { status: 'processing', downloadUrl: null } });
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'recall_processing' });
    w.advance(6 * 60 * 60 * 1000);
    w.mediaScript.push({ id: BOT, recordingCount: 1, recordingStartedAt: null, mixedVideo: { status: 'processing', downloadUrl: null } });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('failed_recall_not_ready');
  });
  it('no mixed video (the switch was off, or the create fell back): none no_video after 30 min', async () => {
    const w = createMeetVideoWorld();
    w.mediaScript.push({ id: BOT, recordingCount: 1, recordingStartedAt: null, mixedVideo: null });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('none_no_video');
    expect(w.row.recall_media_deleted_at).not.toBeNull();
  });
  it('a host off the allow-list: ONE closed alert, failed host_not_allowed, the media LEFT at Recall', async () => {
    const w = createMeetVideoWorld();
    w.mediaScript.push({ id: BOT, recordingCount: 1, recordingStartedAt: null, mixedVideo: { status: 'done', downloadUrl: 'https://cdn.example.com/v.mp4' } });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('failed_host_not_allowed');
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_host_not_allowed', error_type: 'other' });
    expect(w.download.urls).toEqual([]);
    await sweepR1MeetVideos(w.deps, async () => undefined);
    expect(w.recallCalls.filter((c) => c.startsWith('delete:'))).toEqual([]);
    expect(JSON.stringify(w.logs)).not.toContain('cdn.example.com');
  });
  it('the recording was erased (or asked to be): nothing is fetched', async () => {
    const w = createMeetVideoWorld();
    w.state.recording = { status: 'ready', deleteRequested: true };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('none_recording_erased');
    expect(w.download.urls).toEqual([]);
  });
  it('the recording erased WHILE copying: the upload is aborted, nothing stays in R2', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(20 * 1024 * 1024);
    const recording = w.deps.rows.recording.bind(w.deps.rows);
    let reads = 0;
    w.deps.rows.recording = async (id) => (++reads === 2 ? { status: 'ready', deleteRequested: true } : recording(id));
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('none_recording_erased');
    expect(await w.r2.head(KEY)).toBeNull();
    expect(w.r2.openUploadIds()).toEqual([]);
  });
  it('Recall unavailable: wait, never a failure of the booking', async () => {
    const w = createMeetVideoWorld();
    w.mediaScript.push(new RecallError('http_server_error', { operation: 'bot.get_media', httpStatus: 503 }));
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toMatchObject({ outcome: 'defer', code: 'recall_unavailable' });
  });
  it('past 12 attempts: failed fetch_exhausted', async () => {
    const w = createMeetVideoWorld();
    w.row.attempts = 12;
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('failed_fetch_exhausted');
  });
});

describe('the Recall-side delete and the sweep', () => {
  it('a 400 (still processing) at delete: left to the sweep, which deletes it later', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(1024);
    w.deleteScript.push(w.recallError(400));
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row.recall_media_deleted_at).toBeNull();
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_recall_delete_failed', error_type: 'bad_request:400' });
    const report = await sweepR1MeetVideos(w.deps, async () => undefined);
    expect(report).toMatchObject({ recallDeleted: 1 });
    expect(w.row.recall_media_deleted_at).not.toBeNull();
  });
  it.each([409, 404])('a %s at delete counts as deleted', async (status) => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(1024);
    w.deleteScript.push(w.recallError(status));
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.row.recall_media_deleted_at).not.toBeNull();
  });
  it('an erased row still owes its Recall delete: the sweep sends it; overdue after 24 h raises one alert', async () => {
    const w = createMeetVideoWorld();
    Object.assign(w.row, { status: 'deleted', deleted_at: new Date().toISOString() });
    w.deleteScript.push(w.recallError(500));
    w.advance(25 * 60 * 60 * 1000);
    const report = await sweepR1MeetVideos(w.deps, async () => undefined);
    expect(report).toMatchObject({ recallFailed: 1, overdue: 1 });
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_recall_delete_overdue', error_type: 'rows_1' });
    await sweepR1MeetVideos(w.deps, async () => undefined);
    expect(w.row.recall_media_deleted_at).not.toBeNull();
  });
  it('the purge outbox (a cascade-deleted row) is drained', async () => {
    const w = createMeetVideoWorld();
    w.rows.clear();
    w.purge.push({ id: 'p1', recall_bot_id: BOT, attempts: 0, queued_at: new Date().toISOString() });
    expect(await sweepR1MeetVideos(w.deps, async () => undefined)).toMatchObject({ purged: 1 });
    expect(w.recallCalls).toEqual([`delete:${BOT}`]);
  });
  it('an awaiting row gone quiet is enqueued again', async () => {
    const w = createMeetVideoWorld();
    w.advance(60 * 60 * 1000);
    const enqueued: string[] = [];
    expect(await sweepR1MeetVideos(w.deps, async (id) => { enqueued.push(id); })).toMatchObject({ redriven: 1 });
    expect(enqueued).toEqual([SESSION]);
  });
});

describe('erase covers the copy', () => {
  it('the stored video lives under the recording prefix of the attempt: the existing prefix purge removes it', async () => {
    const w = createMeetVideoWorld();
    w.download.bytes = syntheticMp4(1024);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(await w.r2.head(KEY)).not.toBeNull();
    const purged = await purgePrefix(w.r2, `r1/${ROUND}/${SESSION}/`);
    expect(purged.objects).toBeGreaterThanOrEqual(1);
    expect(await w.r2.head(KEY)).toBeNull();
  });
});
