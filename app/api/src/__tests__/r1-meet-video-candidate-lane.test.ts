/**
 * M044 A4: the candidate recording lane (lib/r1/meet/integrity/recording-lane.ts) plugged into the Meet
 * video lane (lib/r1/recording/meet-video.ts), over an offline world (support/r1-candidate-lane-world.ts):
 * a row whose bot did not record the candidate source keeps today's lane exactly; one person on camera
 * copies the mixed file (`mixed_single`); another person on camera never stores the mixed file by
 * default but a candidate-only composite made by the watcher, verified before it is `ready`; every
 * failure leaves the worker's audio and Recall's media on the existing schedule; the after-call pass
 * runs only while its switch is on; no presigned link, name or key ever reaches a log line.
 */
import { describe, expect, it } from 'vitest';
import { RecallError } from '../integrations/recall/errors.js';
import { R1_MEET_VIDEO_PART_BYTES, runR1MeetVideoFetch, sweepR1MeetVideos } from '../lib/r1/recording/meet-video.js';
import { withMeetVideo } from '../lib/r1/recording/summary.js';
import { purgePrefix } from '../lib/r1/recording/erase.js';
import { recordingPrefix } from '../lib/r1/recording/keys.js';
import {
  R1_COMPOSE_MAX_POLLS,
  R1_COMPOSE_PART_URLS,
  R1_POSTCALL_MAX_POLLS,
  classifyR1MeetCall,
  r1MeetMultiPersonVideo,
} from '../lib/r1/meet/integrity/recording-lane.js';
import { BOT, RECALL_URL, ROUND, SESSION, T0, createMeetVideoWorld } from './support/r1-meet-video-world.js';
import { AUDIO_KEY, PARTS_URL, PART_URL, WATCH_SECRET, createCandidateLaneWorld, partsJson, syntheticAvMp4 } from './support/r1-candidate-lane-world.js';

const KEY = `r1/${ROUND}/${SESSION}/meet-video.mp4`;
const metas = (w: { logs: Array<{ meta: Record<string, unknown> }> }) => w.logs.map((l) => l.meta);
const categories = (w: { logs: Array<{ meta: Record<string, unknown> }> }) => metas(w).map((m) => m.error_category);
type World = ReturnType<typeof createCandidateLaneWorld>;

function multiPerson(w: World): void {
  w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
  w.map.push({ participantId: 105, role: 'other', decidedBy: 'rule', at: new Date(T0 + 60_000).toISOString() });
  w.parts.json = partsJson([{ participantId: 101 }, { participantId: 101, type: 'screenshare' }, { participantId: 105 }]);
}

/** Every secret-class value the world hands out: none may appear in a log line. */
function secretsOf(w: World): string[] {
  const out = [RECALL_URL, PARTS_URL, PART_URL(1), PART_URL(2), PART_URL(3), KEY, AUDIO_KEY, SESSION, BOT, WATCH_SECRET,
    'x-mem-op', 'Person Name', 'example.test', 'mem-upload'];
  for (const body of w.watcher.composeBodies) out.push(body.audio_url, body.upload.upload_id, ...body.upload.part_urls.slice(0, 3));
  for (const body of w.watcher.postcallBodies) out.push(...[body.audio_url, body.video_url].filter((url): url is string => url !== null));
  return out;
}

describe('rows whose bot did not record the candidate source keep today\'s lane exactly', () => {
  for (const source of ['speaker', null] as const) {
    it(`video_source ${String(source)}: the same row, the same Recall calls, the same log lines as without the lane`, async () => {
      const plain = createMeetVideoWorld();
      plain.download.bytes = createCandidateLaneWorld().download.bytes;
      const w = createCandidateLaneWorld({ videoSource: source });
      expect(await runR1MeetVideoFetch(plain.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
      expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
      expect(w.row).toEqual(plain.row);
      expect('content' in w.row).toBe(false);
      expect(w.separateCalls).toEqual([]);
      expect(w.recallCalls).toEqual(plain.recallCalls);
      expect(metas(w)).toEqual(metas(plain));
      // Integrity off: the after-step read nothing; the plan read the booking once.
      expect(w.storeCalls).toEqual(['booking']);
      expect(w.watcher.composeBodies).toEqual([]);
      expect(w.watcher.captureDeletes).toEqual([]);
    });
  }

  // M044 A6 (review N1): R1_MEET_VIDEO_SOURCE unset, blank, `speaker` or invalid creates no candidate
  // bot, so the lane does not even read the booking: the row and the calls are today's.
  for (const value of [undefined, '', ' Speaker ', 'bogus'] as const) {
    it(`R1_MEET_VIDEO_SOURCE ${JSON.stringify(value)}: the booking is not read, the row is today's`, async () => {
      const plain = createMeetVideoWorld();
      const w = createCandidateLaneWorld({ videoSource: 'candidate' });
      plain.download.bytes = w.download.bytes;
      if (value === undefined) delete w.env.R1_MEET_VIDEO_SOURCE; else w.env.R1_MEET_VIDEO_SOURCE = value;
      expect(await runR1MeetVideoFetch(plain.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
      expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
      expect(w.storeCalls).toEqual([]);
      expect(w.separateCalls).toEqual([]);
      expect(w.row).toEqual(plain.row);
      expect(metas(w)).toEqual(metas(plain));
    });
  }

  it('a row without a booking is never asked about', async () => {
    const w = createCandidateLaneWorld();
    w.row.booking_id = null;
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.storeCalls).toEqual([]);
  });

  it('a booking whose current bot is another one than the row\'s keeps today\'s lane', async () => {
    const w = createCandidateLaneWorld();
    w.booking.value = { ...w.booking.value!, recallBotId: '7f155000-0000-4000-8000-003000000009' };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row.content).toBeUndefined();
  });
});

describe('one person on camera', () => {
  it('copies the mixed file as today with content mixed_single (candidate map)', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 101, type: 'screenshare' }]);
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.row).toMatchObject({ status: 'ready', key: KEY, content: 'mixed_single', classified_by: 'candidate_map' });
    expect(w.download.urls).toEqual([RECALL_URL]);
    expect(w.separateCalls).toEqual([`recording:${BOT}`, `separate:7f155000-0000-4000-8000-005000000001`]);
    // Recall's media deleted (today), then the watcher's capture (contracts 4.6).
    expect(w.recallCalls).toContain(`delete:${BOT}`);
    expect(w.watcher.captureDeletes).toEqual([null]);
    expect(w.jobs).toEqual([]);
  });

  it('the capture is deleted on every machine named in R1_WATCH_MACHINE_IDS', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on', postcall: 'off' });
    w.env.R1_WATCH_MACHINE_IDS = '3d8d9e1c5e7089, 9080e6f3a12d87';
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.watcher.captureDeletes).toEqual(['3d8d9e1c5e7089', '9080e6f3a12d87']);
  });

  it('no candidate map: one participant with video is one person (classified from Recall\'s parts)', async () => {
    const w = createCandidateLaneWorld();
    w.parts.json = partsJson([{ participantId: 7, isHost: true }, { participantId: 7, type: 'screenshare', isHost: true }]);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row).toMatchObject({ content: 'mixed_single', classified_by: 'recall_parts' });
  });

  it('nobody had a camera on (an empty parts list) is one person', async () => {
    const w = createCandidateLaneWorld();
    w.parts.json = partsJson([]);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row.content).toBe('mixed_single');
  });

  it('a provisional participant (the candidate\'s rejoin, not yet matched) is not another person', async () => {
    const w = createCandidateLaneWorld();
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.map.push({ participantId: 120, role: 'provisional', decidedBy: 'rule', at: new Date(T0 + 1000).toISOString() });
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 120 }]);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row.content).toBe('mixed_single');
  });
});

describe('another person on camera, default setting: a candidate-only composite', () => {
  it('never copies the mixed file; composes from the capture, verifies, stores, deletes at Recall', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    multiPerson(w);
    const first = await runR1MeetVideoFetch(w.deps, SESSION);
    expect(first).toEqual({ outcome: 'defer', code: 'compose_running', delaySeconds: 60 });
    expect(w.row).toMatchObject({ status: 'composing', classified_by: 'candidate_map' });
    expect(w.row.content).toBeUndefined();
    expect(w.download.urls).toEqual([]); // the mixed MP4 was never fetched
    const body = w.watcher.composeBodies[0]!;
    expect(body.upload.part_bytes).toBe(R1_MEET_VIDEO_PART_BYTES);
    expect(body.upload.part_urls).toHaveLength(R1_COMPOSE_PART_URLS);
    expect(body.upload.upload_id).toBe(w.row.upload_id);
    // Only the candidate's own parts: never participant 105's.
    expect(body.fallback_parts.map((p) => [p.participant_id, p.type])).toEqual([[101, 'webcam'], [101, 'screenshare']]);
    expect(body.fallback_parts[0]).toMatchObject({ start_abs_ms: T0, duration_ms: 600_500, url: PART_URL(1) });
    // R22: the worker audio's first sample; av_offset_ms is only the calibration constant.
    expect(body.audio_started_at_ms).toBe(T0 + 1500);
    expect(body.av_offset_ms).toBe(0);
    // R23: the base URL's machine said it holds the capture (no machine ids configured).
    expect(w.watcher.captureAsks).toEqual([null]);
    expect(body).toMatchObject({ booking_id: w.row.booking_id, session_id: SESSION, job_id: w.jobs[0]!.id });
    // R23: no machine ids configured, the base URL's machine answered `held` with its own id: that id.
    expect(w.jobs).toMatchObject([{ kind: 'compose', status: 'running', attempt: 1, machineId: 'a1b2c3d4e5f607' }]);
    expect(w.watcher.composeMachines).toEqual(['a1b2c3d4e5f607']);
    // The presigned audio GET reads the worker's stored OGG.
    const audio = await w.r2.httpFetch(body.audio_url);
    expect(await audio.text()).toBe('OggS-audio');
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_multi_person', error_type: 'candidate_map_compose' });

    w.advance(60_000);
    w.watcher.composeScript.push('running', 'done');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'compose_running', delaySeconds: 60 });
    w.advance(60_000);
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored_composite' });
    expect(w.row).toMatchObject({ status: 'ready', key: KEY, content: 'composite_source', classified_by: 'candidate_map',
      bytes: w.watcher.composite.length, width: 1280, height: 720, duration_ms: 1_200_000, upload_id: null, content_type: 'video/mp4' });
    expect((await w.r2.head(KEY))?.bytes).toBe(w.watcher.composite.length);
    expect(w.jobs[0]).toMatchObject({ status: 'done', content: 'composite_source', polls: 2 });
    expect(w.recallCalls).toContain(`delete:${BOT}`);
    expect(w.row.recall_media_deleted_at).not.toBeNull();
    expect(w.watcher.captureDeletes).toEqual([null]);
    expect(categories(w)).toContain('r1_meet_video_composed');
    for (const secret of secretsOf(w)) expect(JSON.stringify(w.logs)).not.toContain(secret);
    // The participants' names and emails from Recall's parts JSON are stored nowhere.
    expect(JSON.stringify([...w.rows.values(), w.jobs])).not.toMatch(/Person Name|example\.test/);
  });

  it('a composite from Recall\'s 360p parts is stored as composite_360 (the tab notes the lower quality)', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.compositeContent = 'composite_360';
    w.watcher.composite = syntheticAvMp4(1024 * 1024, { width: 640, height: 360 });
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.composeScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored_composite');
    expect(w.row).toMatchObject({ content: 'composite_360', width: 640, height: 360 });
    const summary = withMeetVideo({ state: 'ready', reason: null, mode: 'single', has_video: false, started_at_ms: null, duration_ms: null,
      camera_off_ms: null, degraded_at_ms: null, retention_until: null, deleted_at: null }, w.row as never);
    expect(summary).toMatchObject({ meet_video: 'ready', meet_video_content: 'composite_360', meet_video_width: 640, meet_video_height: 360 });
  });

  it('a composite bigger than one part is completed from every reported etag', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.composite = syntheticAvMp4(R1_MEET_VIDEO_PART_BYTES + 3 * 1024 * 1024);
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.composeScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored_composite');
    expect(w.row.bytes).toBe(w.watcher.composite.length);
  });

  it('compose failed: the upload aborted, Recall\'s media kept, then (A6) the mixed file stored as mixed_multi with one alert', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    multiPerson(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.composeScript.push('failed');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'mixed_fallback', delaySeconds: 60 });
    expect(w.row).toMatchObject({ status: 'awaiting', content: 'mixed_multi', classified_by: 'candidate_map', upload_id: null, failure_reason: null });
    expect(w.r2.openUploadIds()).toEqual([]);
    expect(await w.r2.head(KEY)).toBeNull();
    expect(w.recallCalls.filter((c) => c.startsWith('delete:'))).toEqual([]);
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_mixed_fallback', error_type: 'compose_failed' });
    expect(w.jobs[0]).toMatchObject({ status: 'failed', error: 'capture_short' });
    // The next run copies Recall's mixed file, exactly as today, and only then deletes it at Recall.
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.row).toMatchObject({ status: 'ready', key: KEY, content: 'mixed_multi' });
    expect(w.download.urls).toEqual([RECALL_URL]);
    expect(w.recallCalls.filter((c) => c.startsWith('delete:'))).toEqual([`delete:${BOT}`]);
    const summary = withMeetVideo({ state: 'ready', reason: null, mode: 'single', has_video: false, started_at_ms: null, duration_ms: null,
      camera_off_ms: null, degraded_at_ms: null, retention_until: null, deleted_at: null }, w.row as never);
    expect(summary).toMatchObject({ meet_video: 'ready', has_video: true, meet_video_content: 'mixed_multi' });
  });

  it('the watcher down: three tries, then (A6) the mixed file', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.startError.push('unreachable', 'timeout', 'http_5xx');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('compose_retry');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('compose_retry');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('mixed_fallback');
    expect(w.jobs.map((j) => [j.attempt, j.status, j.error])).toEqual([
      [1, 'failed', 'watcher_unreachable'], [2, 'failed', 'watcher_timeout'], [3, 'failed', 'watcher_http_5xx']]);
    expect(w.download.urls).toEqual([]);
    expect(w.r2.openUploadIds()).toEqual([]);
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_mixed_fallback', error_type: 'watcher_unreachable' });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row).toMatchObject({ status: 'ready', content: 'mixed_multi' });
  });

  it('a watcher that refuses the job (4xx) is not tried again: (A6) the mixed file', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.startError.push('http_4xx');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'mixed_fallback', delaySeconds: 60 });
    expect(w.jobs).toHaveLength(1);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
  });

  it('no watcher configured: no compose is started, (A6) the mixed file is stored as mixed_multi', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.configured = false;
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.row).toMatchObject({ status: 'ready', content: 'mixed_multi', classified_by: 'candidate_map' });
    expect(w.watcher.composeBodies).toEqual([]);
    expect(w.r2.openUploadIds()).toEqual([]);
  });

  it(`at most ${R1_COMPOSE_MAX_POLLS} polls, then (A6) the mixed file`, async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    const codes: string[] = [];
    for (let i = 0; i < 20 && w.row.status === 'composing'; i += 1) codes.push((await runR1MeetVideoFetch(w.deps, SESSION)).code);
    expect(codes.at(-1)).toBe('mixed_fallback');
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_mixed_fallback', error_type: 'compose_timeout' });
    expect(w.jobs.reduce((sum, j) => sum + j.polls, 0)).toBeLessThanOrEqual(R1_COMPOSE_MAX_POLLS);
    expect(w.r2.openUploadIds()).toEqual([]);
  });

  it('a job the watcher lost (404) is tried again', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.composeScript.push('not_found');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('compose_retry');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('compose_running');
    expect(w.jobs.map((j) => [j.attempt, j.status])).toEqual([[1, 'failed'], [2, 'running']]);
    w.watcher.composeScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored_composite');
  });

  it('a composite whose hash does not match is never stored: removed, then (A6) the mixed file', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.lieAboutSha = true;
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.composeScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('mixed_fallback');
    expect(await w.r2.head(KEY)).toBeNull();
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.r2.getBytes(KEY).equals(w.download.bytes)).toBe(true);
  });

  it('a composite without audio is never stored: removed, then (A6) the mixed file', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.composite = syntheticAvMp4(1024 * 1024, { audio: false });
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.composeScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('mixed_fallback');
    expect(await w.r2.head(KEY)).toBeNull();
    expect(w.row).toMatchObject({ status: 'awaiting', content: 'mixed_multi' });
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_mixed_fallback', error_type: 'compose_no_audio' });
  });

  it('no worker audio to compose with: no compose, (A6) the mixed file', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.recording.value = { ...w.recording.value!, status: 'failed', audioKey: null };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.row).toMatchObject({ status: 'ready', content: 'mixed_multi' });
    expect(w.watcher.composeBodies).toEqual([]);
    expect(w.r2.openUploadIds()).toEqual([]);
  });

  it('the worker audio still being finalized: wait', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.recording.value = { ...w.recording.value!, status: 'finishing' };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'audio_pending', delaySeconds: 300 });
    expect(w.row.status).toBe('awaiting');
  });

  it('an erase asked for mid-way: the upload aborted, the job ended, the row none, the capture deleted', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on', postcall: 'off' });
    multiPerson(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.recording.value = { ...w.recording.value!, deleteRequested: true };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'none_recording_erased' });
    expect(w.row).toMatchObject({ status: 'none', failure_reason: 'recording_erased', upload_id: null });
    expect(w.r2.openUploadIds()).toEqual([]);
    expect(w.jobs[0]).toMatchObject({ status: 'failed', error: 'erased' });
    expect(w.watcher.captureDeletes).toEqual([null]);
  });

  it('review 552 N4: the erase pipeline mid-compose aborts the composite\'s upload (parts already sent), removes the stills, and the lane never stores after it', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on', postcall: 'off' });
    multiPerson(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.row.status).toBe('composing');
    const uploadId = String(w.row.upload_id);
    // The watcher has sent two parts of the composite, and one evidence still sits under integrity/.
    w.r2.putPart(uploadId, 1, new Uint8Array(R1_MEET_VIDEO_PART_BYTES));
    w.r2.putPart(uploadId, 2, new Uint8Array(1024));
    const prefix = recordingPrefix(ROUND, SESSION);
    w.r2.putObject(`${prefix}integrity/7f155000-0000-4000-8000-00f1a6000001-1.jpg`, new Uint8Array(10), 'image/jpeg');
    // erase.ts step 3-4, and what the 0155 erase trigger does to the video row (deleted, upload_id cleared).
    const purged = await purgePrefix(w.r2, prefix);
    expect(purged.uploads).toBeGreaterThanOrEqual(1);
    Object.assign(w.row, { status: 'deleted', upload_id: null, bucket: null, key: null });
    expect(w.r2.openUploadIds()).toEqual([]);
    expect(w.r2.objectKeys().filter((key) => key.startsWith(prefix))).toEqual([]);
    // The watcher answers done afterwards: the lane neither completes nor copies anything.
    w.watcher.composeScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).outcome).toBe('done');
    expect(await w.r2.head(KEY)).toBeNull();
    expect(w.r2.objectKeys().filter((key) => key.startsWith(prefix))).toEqual([]);
    expect(w.row.status).toBe('deleted');
    expect(w.download.urls).toEqual([]);
  });

  it('an erase that lands after the watcher finished: nothing is stored', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.composeScript.push('done');
    const status = w.candidate;
    void status;
    // The erase asked for between the poll's own check (read 1) and the store: the second check catches it.
    const recordingRead = w.jobsStore.recording.bind(w.jobsStore);
    let reads = 0;
    w.jobsStore.recording = async (id) => { reads += 1; return reads >= 2 ? { ...(await recordingRead(id))!, deleteRequested: true } : recordingRead(id); };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('none_recording_erased');
    expect(await w.r2.head(KEY)).toBeNull();
  });

  it('an erase before the plan: today\'s answer, the watcher is never asked', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.state.recording = { status: 'ready', deleteRequested: true };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'none_recording_erased' });
    expect(w.watcher.composeBodies).toEqual([]);
  });

  it('R23: the job goes to the machine that holds the capture, with its id recorded on the job', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.env.R1_WATCH_MACHINE_IDS = '3d8d9e1c5e7089,9080e6f3a12d87';
    w.watcher.captureHeldBy = '9080e6f3a12d87';
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.watcher.captureAsks).toEqual(['3d8d9e1c5e7089', '9080e6f3a12d87']);
    expect(w.jobs[0]).toMatchObject({ kind: 'compose', machineId: '9080e6f3a12d87' });
    expect(w.watcher.composeMachines).toEqual(['9080e6f3a12d87']);
  });

  it('R23: no machine holds the capture: straight to the 360p parts through any machine', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.captureHeldBy = undefined;
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.jobs[0]).toMatchObject({ machineId: null });
    expect(w.watcher.composeMachines).toEqual([null]);
    expect(w.watcher.composeBodies[0]!.fallback_parts).toHaveLength(2);
  });

  it('neither a capture nor a candidate part: no job, (A6) the mixed file', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.watcher.captureHeldBy = undefined;
    w.separate.list = { count: 1, status: 'failed', downloadUrl: null, format: 'mp4' };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'mixed_fallback', delaySeconds: 60 });
    expect(w.jobs).toEqual([]);
    expect(w.r2.openUploadIds()).toEqual([]);
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_mixed_fallback', error_type: 'compose_no_inputs' });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
  });

  it('a person on camera nobody classified is never assumed to be the candidate', async () => {
    const w = createCandidateLaneWorld();
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 130 }]);
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.row.status).toBe('composing');
    expect(w.watcher.composeBodies[0]!.fallback_parts.map((p) => p.participant_id)).toEqual([101]);
  });

  it('no candidate map: two people with video, the candidate is the one non-host', async () => {
    const w = createCandidateLaneWorld();
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 7, isHost: true }]);
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.row).toMatchObject({ status: 'composing', classified_by: 'recall_parts' });
    expect(w.watcher.composeBodies[0]!.fallback_parts.map((p) => p.participant_id)).toEqual([101]);
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_multi_person', error_type: 'recall_parts_compose' });
  });

  it('no candidate map and two non-hosts: the candidate is unknown, (A6) the mixed file as mixed_multi', async () => {
    const w = createCandidateLaneWorld();
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 102 }]);
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.row).toMatchObject({ content: 'mixed_multi', classified_by: 'recall_parts' });
    expect(w.watcher.composeBodies).toEqual([]);
  });

  it('a Recall part link off the host allow-list is never handed to the watcher', async () => {
    const w = createCandidateLaneWorld();
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.parts.json = partsJson([{ participantId: 101, host: 'evil.example.org' }, { participantId: 101 }, { participantId: 105 }]);
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.watcher.composeBodies[0]!.fallback_parts.map((p) => p.url)).toEqual([PART_URL(2)]);
  });
});

describe('the setting R1_MEET_MULTI_PERSON_VIDEO', () => {
  it('reads candidate by default and on anything it does not know (with the alert)', () => {
    expect(r1MeetMultiPersonVideo({})).toEqual({ setting: 'candidate', invalid: false });
    expect(r1MeetMultiPersonVideo({ R1_MEET_MULTI_PERSON_VIDEO: ' Mixed ' })).toEqual({ setting: 'mixed', invalid: false });
    expect(r1MeetMultiPersonVideo({ R1_MEET_MULTI_PERSON_VIDEO: 'both' })).toEqual({ setting: 'candidate', invalid: true });
  });

  it('mixed: another person on camera copies the mixed file as today, content mixed_multi', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.env.R1_MEET_MULTI_PERSON_VIDEO = 'mixed';
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row).toMatchObject({ status: 'ready', content: 'mixed_multi', classified_by: 'candidate_map' });
    expect(w.watcher.composeBodies).toEqual([]);
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_multi_person', error_type: 'candidate_map_mixed' });
  });

  it('an unknown value keeps the candidate-only default and alerts', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.env.R1_MEET_MULTI_PERSON_VIDEO = 'everyone';
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.row.status).toBe('composing');
    expect(categories(w)).toContain('r1_meet_multi_person_video_invalid');
  });
});

describe('the per-participant list', () => {
  it('still being made: wait, then (6 h after the recording start) unavailable: with no map, (A6) the mixed file', async () => {
    const w = createCandidateLaneWorld();
    w.separate.list = { count: 1, status: 'processing', downloadUrl: null, format: 'mp4' };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'parts_pending', delaySeconds: 300 });
    expect(w.row).toMatchObject({ status: 'awaiting', attempts: 0 });
    w.advance(6 * 60 * 60 * 1000);
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.row).toMatchObject({ content: 'mixed_multi', classified_by: 'unclassified' });
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_parts_unavailable', error_type: 'parts_timeout' });
    expect(metas(w)).toContainEqual({ error_category: 'r1_meet_video_mixed_fallback', error_type: 'parts_unavailable' });
  });

  it('failed at Recall: the candidate map alone decides (another person in the map: compose from the capture)', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.separate.list = { count: 1, status: 'failed', downloadUrl: null, format: 'mp4' };
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.row.status).toBe('composing');
    expect(w.watcher.composeBodies[0]!.fallback_parts).toEqual([]);
  });

  it('failed at Recall, the map names only the candidate: one person', async () => {
    const w = createCandidateLaneWorld();
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.separate.list = { count: 1, status: 'failed', downloadUrl: null, format: 'mp4' };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row.content).toBe('mixed_single');
  });

  it('a malformed parts document is refused whole (fail closed): never read as one person, (A6) the mixed file as mixed_multi', async () => {
    const w = createCandidateLaneWorld();
    w.parts.json = Buffer.from(JSON.stringify([{ participant: { id: 'x' } }]));
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.row).toMatchObject({ content: 'mixed_multi', classified_by: 'unclassified' });
  });

  it('Recall unreachable: wait', async () => {
    const w = createCandidateLaneWorld();
    w.separate.list = new RecallError('http_server_error', { operation: 'video_separate.list', httpStatus: 503 });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('recall_unavailable');
  });
});

describe('classification (pure)', () => {
  const row = (participantId: number, role: 'candidate' | 'other' | 'host' | 'provisional') => ({ participantId, role, decidedBy: 'rule' as const, at: '' });
  it('host on camera with a candidate is multi-person', () => {
    expect(classifyR1MeetCall([{ participantId: 1, isHost: false }, { participantId: 2, isHost: true }], [row(1, 'candidate'), row(2, 'host')]).multi).toBe(true);
  });
  it('a host in the map but never on camera is one person', () => {
    expect(classifyR1MeetCall([{ participantId: 1, isHost: false }], [row(1, 'candidate'), row(2, 'host')]).multi).toBe(false);
  });
  it('neither parts nor a candidate: unknown', () => {
    expect(classifyR1MeetCall(null, [row(3, 'provisional')]).known).toBe(false);
  });
});

describe('the after-call pass (R1_MEET_INTEGRITY_POSTCALL)', () => {
  function liveFlags(w: World): void {
    w.flags.push(
      { id: 'f-live-1', flag8: 'aaaaaaaa', origin: 'live', detectionId: 'd1', ruleId: 'face_absent', startedAt: new Date(T0 + 60_000).toISOString(),
        endedAt: new Date(T0 + 70_000).toISOString(), postCallDetectionId: null, postCallStatus: 'none' },
      { id: 'f-live-2', flag8: 'bbbbbbbb', origin: 'live', detectionId: 'd2', ruleId: 'voice_mismatch', startedAt: new Date(T0 + 3_000_000).toISOString(),
        endedAt: null, postCallDetectionId: null, postCallStatus: 'none' },
      { id: 'f-live-3', flag8: 'cccccccc', origin: 'live', detectionId: 'd3', ruleId: 'participant_joined', startedAt: new Date(T0 + 100_000).toISOString(),
        endedAt: null, postCallDetectionId: null, postCallStatus: 'none' },
    );
  }

  it('on: after the file is ready, one job with the stored video and the worker audio; its result kept; live flags reconciled', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff' });
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    liveFlags(w);
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'postcall_running', delaySeconds: 60 });
    expect(w.row.status).toBe('ready');
    expect(w.jobs).toMatchObject([{ kind: 'post_call', status: 'running', attempt: 1, withVideo: true }]);
    const body = w.watcher.postcallBodies[0]!;
    expect(body).toMatchObject({ job_id: w.jobs[0]!.id, session_id: SESSION, round_id: ROUND, recording_started_at: new Date(T0).toISOString(),
      candidate_only_inputs: null, audio_started_at_ms: T0 + 1500 });
    expect(Object.keys(body.rules)).toHaveLength(12);
    expect(await (await w.r2.httpFetch(body.video_url!)).arrayBuffer().then((b) => b.byteLength)).toBe(w.row.bytes);
    expect(await (await w.r2.httpFetch(body.audio_url!)).text()).toBe('OggS-audio');
    expect(w.flags.map((f) => f.postCallStatus)).toEqual(['pending', 'pending', 'pending']);

    w.watcher.postcallScript.push('running');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    w.watcher.postcallScript.push('done');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'already_ready' });
    expect(w.jobs[0]).toMatchObject({ status: 'done', offsetFileMs: 240, offsetFileConfidence: 'good', coverageVideoS: 1500, coverageAudioS: 1500,
      offsetAudioMs: -35, offsetAudioConfidence: 'low', source: 'file' });
    // Inside the video coverage, unmatched: not confirmed. Past the audio coverage: not covered. Events-made: never re-detected.
    expect(w.flags.map((f) => f.postCallStatus)).toEqual(['not_confirmed', 'not_covered', 'not_covered']);
    expect(categories(w)).toContain('r1_integrity_postcall_done');
    for (const secret of secretsOf(w)) expect(JSON.stringify(w.logs)).not.toContain(secret);
    // Done: later runs start nothing.
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('already_ready');
    expect(w.watcher.postcallBodies).toHaveLength(1);
  });

  it('off: nothing is enqueued and nothing else differs', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    liveFlags(w);
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.jobs).toEqual([]);
    expect(w.watcher.postcallBodies).toEqual([]);
    expect(w.flags.map((f) => f.postCallStatus)).toEqual(['none', 'none', 'none']);
  });

  it('the integrity switch off: no pass, whatever the post-call switch says', async () => {
    const w = createCandidateLaneWorld({ postcall: 'on' });
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.jobs).toEqual([]);
    expect(w.storeCalls).toEqual(['booking', 'candidateMap']);
  });

  it('a booking whose effective mode is off (staff, not a staff trial): no pass', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff' });
    w.booking.value = { ...w.booking.value!, staffTrial: false };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.jobs).toEqual([]);
    expect(w.watcher.captureDeletes).toEqual([]);
  });

  it('a speaker-view file: audio rules only (no video handed over)', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on', videoSource: 'speaker' });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.watcher.postcallBodies[0]).toMatchObject({ video_url: null, candidate_only_inputs: null, audio_started_at_ms: T0 + 1500 });
    expect(w.jobs[0]!.withVideo).toBe(false);
  });

  it('an audio-only call (no video at Recall): the pass runs on the worker audio once the attempt ended', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    w.mediaScript.push({ id: BOT, recordingCount: 0, recordingStartedAt: null, recordingStatus: null, mixedVideo: null });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.row.status).toBe('none');
    expect(w.watcher.postcallBodies[0]!.video_url).toBeNull();
  });

  it('three failed tries: every pending flag reads not covered', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    liveFlags(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.postcallScript.push('failed');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_retry');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    w.watcher.postcallScript.push('not_found');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_retry');
    w.watcher.startError.push('unreachable');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('already_ready');
    expect(w.jobs.map((j) => [j.attempt, j.status, j.error])).toEqual([
      [1, 'failed', 'decode_failed'], [2, 'failed', 'watcher_lost'], [3, 'failed', 'watcher_unreachable']]);
    expect(w.flags.map((f) => f.postCallStatus)).toEqual(['not_covered', 'not_covered', 'not_covered']);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('already_ready');
    expect(w.jobs).toHaveLength(3);
  });

  it('a job past its poll budget is ended and tried again', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    await runR1MeetVideoFetch(w.deps, SESSION);
    for (let i = 0; i < 12; i += 1) await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.jobs[0]).toMatchObject({ status: 'running', polls: 12 });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_retry');
    expect(w.jobs[0]).toMatchObject({ status: 'failed', error: 'postcall_timeout' });
  });

  it('the worker audio not stored yet: wait; no recording row at all: the candidate-only video alone', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    w.recording.value = { ...w.recording.value!, status: 'finishing', audioKey: null };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_audio_pending');
    expect(w.jobs).toEqual([]);
    w.recording.value = null;
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.watcher.postcallBodies[0]).toMatchObject({ audio_url: null, audio_started_at_ms: T0 });
  });

  it('R19: a mixed_multi file is never handed over: the candidate-only inputs instead (capture and parts)', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    multiPerson(w);
    w.env.R1_MEET_MULTI_PERSON_VIDEO = 'mixed';
    w.env.R1_WATCH_MACHINE_IDS = '3d8d9e1c5e7089';
    w.watcher.captureHeldBy = '3d8d9e1c5e7089';
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.row.content).toBe('mixed_multi');
    const body = w.watcher.postcallBodies[0]!;
    expect(body.video_url).toBeNull();
    expect(body.audio_url).not.toBeNull();
    expect(body.candidate_only_inputs).toMatchObject({ capture: true });
    expect(body.candidate_only_inputs!.parts.map((p) => p.participant_id)).toEqual([101, 101]);
    expect(w.jobs[0]).toMatchObject({ withVideo: true, machineId: '3d8d9e1c5e7089' });
    expect(w.watcher.postcallMachines).toEqual(['3d8d9e1c5e7089']);
  });

  it('R19: a candidate-only file with no worker audio still runs (video only)', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    w.recording.value = { ...w.recording.value!, status: 'failed', audioKey: null };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.watcher.postcallBodies[0]).toMatchObject({ audio_url: null, audio_started_at_ms: T0 + 1500, candidate_only_inputs: null });
    expect(w.watcher.postcallBodies[0]!.video_url).not.toBeNull();
  });

  it('R19: neither the video nor the audio: no job', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on', videoSource: 'speaker' });
    w.recording.value = { ...w.recording.value!, status: 'failed', audioKey: null };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('stored');
    expect(w.jobs).toEqual([]);
    expect(metas(w)).toContainEqual({ error_category: 'r1_integrity_postcall_skipped', error_type: 'no_inputs' });
  });

  it('after a composite the pass gets the candidate-only file', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    multiPerson(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    w.watcher.composeScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.row.content).toBe('composite_source');
    expect(w.jobs.map((j) => j.kind)).toEqual(['compose', 'post_call']);
    expect(w.jobs[1]!.withVideo).toBe(true);
  });
});

describe('a job started through Fly\'s proxy is polled on every listed machine (2026-12-14, watcher_lost x3)', () => {
  // The watcher app runs two machines and a job lives in one machine's memory. A job registered with no
  // machine id was started through the proxy, so a status call through the proxy can land on the other
  // machine and answer 404: the lane asks every listed machine by id before it believes `not_found`.
  const A = '3d8d9e1c5e7089';
  const B = '9080e6f3a12d87';
  const GONE = '5a5a5a5a5a5a5a';
  const FOUND = 'r1_integrity_job_found_by_asking';
  const asks = (w: World) => w.watcher.statusAsks.map((a) => [a.kind, a.machine]);
  const found = (w: World) => metas(w).filter((m) => m.error_category === FOUND);
  const spentOf = (w: World) => w.jobs.reduce((sum, j) => sum + j.polls + (j.status === 'failed' ? 1 : 0), 0);

  /** One person on camera, both machines listed: the after-call job starts with no machine id. */
  async function postcallThroughProxy(): Promise<World> {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    w.env.R1_WATCH_MACHINE_IDS = `${A},${B}`;
    w.flags.push({ id: 'f-live-1', flag8: 'aaaaaaaa', origin: 'live', detectionId: 'd1', ruleId: 'face_absent',
      startedAt: new Date(T0 + 60_000).toISOString(), endedAt: new Date(T0 + 70_000).toISOString(), postCallDetectionId: null, postCallStatus: 'none' });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.jobs).toMatchObject([{ kind: 'post_call', status: 'running', attempt: 1, machineId: null }]);
    expect(w.watcher.postcallMachines).toEqual([null]);
    return w;
  }

  /** Another person on camera, no machine holds the capture: the compose job starts with no machine id. */
  async function composeThroughProxy(): Promise<World> {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    w.env.R1_WATCH_MACHINE_IDS = `${A},${B}`;
    w.watcher.captureHeldBy = undefined;
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('compose_running');
    expect(w.jobs).toMatchObject([{ kind: 'compose', status: 'running', attempt: 1, machineId: null }]);
    return w;
  }

  it('post_call found on the second machine: done at attempt 1, one start, flags reconciled once, both machines asked each poll', async () => {
    const w = await postcallThroughProxy();
    w.watcher.jobHeldBy = B;
    w.watcher.postcallScript.push('running', 'done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.jobs[0]).toMatchObject({ status: 'running', polls: 1 });
    expect(asks(w)).toEqual([['post_call', A], ['post_call', B]]);
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'already_ready' });
    expect(asks(w)).toEqual([['post_call', A], ['post_call', B], ['post_call', A], ['post_call', B]]);
    expect(w.watcher.statusAsks.every((a) => a.jobId === w.jobs[0]!.id)).toBe(true);
    expect(w.jobs).toHaveLength(1);
    expect(w.jobs[0]).toMatchObject({ attempt: 1, status: 'done', error: null, polls: 2, coverageVideoS: 1500, source: 'file' });
    expect(w.watcher.postcallBodies).toHaveLength(1);
    expect(w.flags.map((f) => f.postCallStatus)).toEqual(['not_confirmed']);
    expect(categories(w).filter((c) => c === 'r1_integrity_postcall_done')).toHaveLength(1);
    expect(categories(w)).not.toContain('r1_integrity_postcall_failed');
    // Done: later runs ask nobody.
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('already_ready');
    expect(w.watcher.statusAsks).toHaveLength(4);
  });

  it('post_call held by the first machine: its answer wins, and the second was asked side by side', async () => {
    const w = await postcallThroughProxy();
    w.watcher.jobHeldBy = A;
    w.watcher.postcallScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('already_ready');
    expect(asks(w)).toEqual([['post_call', A], ['post_call', B]]);
    expect(w.jobs).toMatchObject([{ attempt: 1, status: 'done', polls: 1 }]);
  });

  it('post_call that no listed machine knows: failed / watcher_lost and a new try, as today', async () => {
    const w = await postcallThroughProxy();
    w.watcher.jobHeldBy = GONE;
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_retry');
    expect(asks(w)).toEqual([['post_call', A], ['post_call', B]]);
    expect(w.jobs[0]).toMatchObject({ status: 'failed', error: 'watcher_lost', polls: 1 });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.jobs.map((j) => [j.attempt, j.status])).toEqual([[1, 'failed'], [2, 'running']]);
    expect(found(w)).toEqual([]);
  });

  it('post_call: one machine not_found, the holder unreachable: poll again; at the budget postcall_timeout, never watcher_lost', async () => {
    const w = await postcallThroughProxy();
    w.watcher.jobHeldBy = B;
    w.watcher.machineError.set(B, 'unreachable');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'postcall_poll_failed', delaySeconds: 60 });
    expect(w.jobs[0]).toMatchObject({ status: 'running', polls: 1 });
    for (let i = 1; i < R1_POSTCALL_MAX_POLLS; i += 1) expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_poll_failed');
    expect(w.jobs[0]).toMatchObject({ status: 'running', polls: R1_POSTCALL_MAX_POLLS });
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_retry');
    expect(w.jobs[0]).toMatchObject({ status: 'failed', error: 'postcall_timeout' });
    expect(w.jobs.some((j) => j.error === 'watcher_lost')).toBe(false);
  });

  it('post_call: the holder answers done while the other machine fails: the holder wins', async () => {
    const w = await postcallThroughProxy();
    w.watcher.jobHeldBy = B;
    w.watcher.machineError.set(A, 'http_5xx');
    w.watcher.postcallScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('already_ready');
    expect(w.jobs).toMatchObject([{ attempt: 1, status: 'done', error: null, polls: 1 }]);
  });

  it('post_call with ONE machine listed and no machine id: that machine is asked by id, not the proxy', async () => {
    const w = createCandidateLaneWorld({ integrity: 'on' });
    w.env.R1_WATCH_MACHINE_IDS = A;
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_running');
    expect(w.jobs).toMatchObject([{ kind: 'post_call', status: 'running', machineId: null }]);
    w.watcher.jobHeldBy = A;
    w.watcher.postcallScript.push('done');
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('already_ready');
    expect(asks(w)).toEqual([['post_call', A]]);
    expect(w.jobs).toMatchObject([{ attempt: 1, status: 'done', polls: 1 }]);
  });

  for (const error of ['timeout', 'http_5xx', 'http_4xx', 'malformed'] as const) {
    it(`post_call: one machine not_found, the other ${error}: poll again, the job stays running`, async () => {
      const w = await postcallThroughProxy();
      w.watcher.jobHeldBy = B;
      w.watcher.machineError.set(B, error);
      expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('postcall_poll_failed');
      expect(w.jobs).toMatchObject([{ status: 'running', polls: 1, error: null }]);
    });
  }

  it('the client unconfigured after the start (no machines to ask): poll again, never watcher_lost (both kinds)', async () => {
    const p = await postcallThroughProxy();
    p.watcher.configured = false;
    expect((await runR1MeetVideoFetch(p.deps, SESSION)).code).toBe('postcall_poll_failed');
    expect(p.jobs).toMatchObject([{ status: 'running', polls: 1, error: null }]);
    expect(asks(p)).toEqual([['post_call', null]]);

    const c = await composeThroughProxy();
    c.watcher.configured = false;
    expect((await runR1MeetVideoFetch(c.deps, SESSION)).code).toBe('compose_poll_failed');
    expect(c.jobs).toMatchObject([{ status: 'running', polls: 1, error: null }]);
    expect(asks(c)).toEqual([['compose', null]]);
  });

  it('a job pinned to a listed machine: exactly one status call, to that machine (both kinds)', async () => {
    const c = createCandidateLaneWorld();
    multiPerson(c);
    c.env.R1_WATCH_MACHINE_IDS = `${A},${B}`;
    c.watcher.captureHeldBy = B;
    await runR1MeetVideoFetch(c.deps, SESSION);
    expect(c.jobs[0]).toMatchObject({ kind: 'compose', machineId: B });
    expect((await runR1MeetVideoFetch(c.deps, SESSION)).code).toBe('compose_running');
    expect(c.watcher.statusAsks).toEqual([{ kind: 'compose', jobId: c.jobs[0]!.id, machine: B }]);

    const p = createCandidateLaneWorld({ integrity: 'on' });
    multiPerson(p);
    p.env.R1_MEET_MULTI_PERSON_VIDEO = 'mixed';
    p.env.R1_WATCH_MACHINE_IDS = `${A},${B}`;
    p.watcher.captureHeldBy = A;
    expect((await runR1MeetVideoFetch(p.deps, SESSION)).code).toBe('postcall_running');
    expect(p.jobs[0]).toMatchObject({ kind: 'post_call', machineId: A });
    expect((await runR1MeetVideoFetch(p.deps, SESSION)).code).toBe('postcall_running');
    expect(p.watcher.statusAsks).toEqual([{ kind: 'post_call', jobId: p.jobs[0]!.id, machine: A }]);
  });

  it('no machine ids configured, a job with no machine id: exactly one call through the proxy (both kinds)', async () => {
    const p = createCandidateLaneWorld({ integrity: 'on' });
    await runR1MeetVideoFetch(p.deps, SESSION);
    expect(p.jobs[0]).toMatchObject({ kind: 'post_call', machineId: null });
    expect((await runR1MeetVideoFetch(p.deps, SESSION)).code).toBe('postcall_running');
    expect(p.watcher.statusAsks).toEqual([{ kind: 'post_call', jobId: p.jobs[0]!.id, machine: null }]);

    const c = createCandidateLaneWorld();
    multiPerson(c);
    c.watcher.captureHeldBy = undefined;
    await runR1MeetVideoFetch(c.deps, SESSION);
    expect(c.jobs[0]).toMatchObject({ kind: 'compose', machineId: null });
    expect((await runR1MeetVideoFetch(c.deps, SESSION)).code).toBe('compose_running');
    expect(c.watcher.statusAsks).toEqual([{ kind: 'compose', jobId: c.jobs[0]!.id, machine: null }]);
  });

  it('compose found on the second machine: the composite is stored', async () => {
    const w = await composeThroughProxy();
    w.watcher.jobHeldBy = B;
    w.watcher.composeScript.push('done');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored_composite' });
    expect(asks(w)).toEqual([['compose', A], ['compose', B]]);
    expect(w.jobs).toMatchObject([{ attempt: 1, status: 'done', polls: 1 }]);
    expect(w.row).toMatchObject({ status: 'ready', content: 'composite_source' });
    expect(found(w)).toEqual([{ error_category: FOUND, error_type: 'compose_done' }]);
  });

  it('compose that no listed machine knows: watcher_lost, then a new try with two polls spent', async () => {
    const w = await composeThroughProxy();
    w.watcher.jobHeldBy = GONE;
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('compose_retry');
    expect(asks(w)).toEqual([['compose', A], ['compose', B]]);
    expect(w.jobs[0]).toMatchObject({ status: 'failed', error: 'watcher_lost', polls: 1 });
    expect(spentOf(w)).toBe(2);
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('compose_running');
    expect(w.jobs.map((j) => [j.attempt, j.status])).toEqual([[1, 'failed'], [2, 'running']]);
    expect(spentOf(w)).toBe(2);
  });

  it('compose: one machine not_found, the holder unreachable: poll again, the job stays running', async () => {
    const w = await composeThroughProxy();
    w.watcher.jobHeldBy = B;
    w.watcher.machineError.set(B, 'unreachable');
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'defer', code: 'compose_poll_failed', delaySeconds: 60 });
    expect(w.jobs).toMatchObject([{ status: 'running', polls: 1, error: null }]);
    expect(w.row.status).toBe('composing');
  });

  it('a job pinned to a machine no longer listed is asked on every listed machine (both kinds)', async () => {
    const c = createCandidateLaneWorld();
    multiPerson(c);
    c.env.R1_WATCH_MACHINE_IDS = `${A},${B}`;
    c.watcher.captureHeldBy = B;
    await runR1MeetVideoFetch(c.deps, SESSION);
    expect(c.jobs[0]).toMatchObject({ kind: 'compose', machineId: B });
    // B was replaced: the client would drop the unlisted id and go through the proxy.
    c.env.R1_WATCH_MACHINE_IDS = `${A},${GONE}`;
    c.watcher.jobHeldBy = GONE;
    c.watcher.composeScript.push('done');
    expect((await runR1MeetVideoFetch(c.deps, SESSION)).code).toBe('stored_composite');
    expect(asks(c)).toEqual([['compose', A], ['compose', GONE]]);

    const p = createCandidateLaneWorld({ integrity: 'on' });
    multiPerson(p);
    p.env.R1_MEET_MULTI_PERSON_VIDEO = 'mixed';
    p.env.R1_WATCH_MACHINE_IDS = `${A},${B}`;
    p.watcher.captureHeldBy = A;
    await runR1MeetVideoFetch(p.deps, SESSION);
    expect(p.jobs[0]).toMatchObject({ kind: 'post_call', machineId: A });
    p.env.R1_WATCH_MACHINE_IDS = `${B},${GONE}`;
    p.watcher.jobHeldBy = GONE;
    expect((await runR1MeetVideoFetch(p.deps, SESSION)).code).toBe('postcall_running');
    expect(asks(p)).toEqual([['post_call', B], ['post_call', GONE]]);
  });

  it('one closed log line when a job is found by asking each machine; none for a pinned job; no ids in it', async () => {
    const w = await postcallThroughProxy();
    w.watcher.jobHeldBy = B;
    w.watcher.postcallScript.push('running', 'done');
    await runR1MeetVideoFetch(w.deps, SESSION);
    await runR1MeetVideoFetch(w.deps, SESSION);
    expect(w.jobs[0]).toMatchObject({ status: 'done' });
    expect(found(w)).toEqual([{ error_category: FOUND, error_type: 'post_call_done' }]);
    const line = JSON.stringify(found(w));
    for (const id of [A, B, w.jobs[0]!.id, SESSION]) expect(line).not.toContain(id);
    for (const secret of secretsOf(w)) expect(JSON.stringify(w.logs)).not.toContain(secret);

    const p = createCandidateLaneWorld({ integrity: 'on' });
    multiPerson(p);
    p.env.R1_MEET_MULTI_PERSON_VIDEO = 'mixed';
    p.env.R1_WATCH_MACHINE_IDS = `${A},${B}`;
    p.watcher.captureHeldBy = A;
    p.watcher.postcallScript.push('running', 'done');
    await runR1MeetVideoFetch(p.deps, SESSION);
    await runR1MeetVideoFetch(p.deps, SESSION);
    await runR1MeetVideoFetch(p.deps, SESSION);
    expect(p.jobs[0]).toMatchObject({ machineId: A, status: 'done' });
    expect(found(p)).toEqual([]);
  });
});

describe('the sweep', () => {
  it('re-enqueues composing rows and running jobs; the existing sweep work is unchanged', async () => {
    const w = createCandidateLaneWorld();
    multiPerson(w);
    await runR1MeetVideoFetch(w.deps, SESSION);
    const enqueued: string[] = [];
    await sweepR1MeetVideos(w.deps, async (id) => { enqueued.push(id); });
    expect(enqueued).toEqual([SESSION]);
    expect(w.storeCalls.filter((c) => c.startsWith('stale'))).toEqual(['staleComposing', 'staleRunning']);
  });

  it('no watcher configured (every switch off, review 552 S3): the lane\'s sweep reads nothing', async () => {
    const w = createCandidateLaneWorld();
    w.watcher.configured = false;
    for (const name of Object.keys(w.env)) if (name.startsWith('R1_WATCH_') || name.startsWith('R1_MEET_')) delete w.env[name];
    const enqueued: string[] = [];
    await sweepR1MeetVideos(w.deps, async (id) => { enqueued.push(id); });
    expect(w.storeCalls).toEqual([]);
    // Only today's own sweep work (the awaiting row) is re-enqueued.
    expect(enqueued).toEqual([SESSION]);
  });
});
