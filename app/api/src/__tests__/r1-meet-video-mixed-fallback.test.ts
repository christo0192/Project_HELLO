/**
 * M044 A6 (review of PR #552, BLOCKER; the orchestrator's binding ruling): a Meet interview must NEVER
 * end with no stored video when Recall has a usable mixed MP4.
 *
 *   - The per-participant list wait, the worker-audio wait and a booking or map read that fails never
 *     spend the row's 12 claims (R1_MEET_VIDEO_MAX_ATTEMPTS): they have their own deadline, 6 h from
 *     Recall's recording start.
 *   - When the candidate-only file cannot be made (the call cannot be classified, its candidate is
 *     unknown, no watcher is configured, no worker audio, a compose that fails for good, or the list
 *     never came within its 6 h), Recall's mixed MP4 is stored exactly as main does, with content
 *     `mixed_multi` (other people may be visible), `classified_by` saying what the decision was made from
 *     (`unclassified` when nothing could say), and ONE closed alert `r1_meet_video_mixed_fallback`.
 *
 * Offline world: support/r1-candidate-lane-world.ts (no network, no database, no real ids).
 */
import { describe, expect, it } from 'vitest';
import { R1_MEET_VIDEO_MAX_ATTEMPTS, R1_MEET_VIDEO_WAIT_SECONDS, runR1MeetVideoFetch } from '../lib/r1/recording/meet-video.js';
import { R1_MEET_VIDEO_MIXED_FALLBACK } from '../lib/r1/meet/integrity/recording-lane.js';
import { RECALL_URL, ROUND, SESSION, T0 } from './support/r1-meet-video-world.js';
import { PARTS_URL, createCandidateLaneWorld, partsJson } from './support/r1-candidate-lane-world.js';

const KEY = `r1/${ROUND}/${SESSION}/meet-video.mp4`;
type World = ReturnType<typeof createCandidateLaneWorld>;
const fallbacks = (w: World) => w.logs.map((l) => l.meta).filter((m) => m.error_category === R1_MEET_VIDEO_MIXED_FALLBACK);

/** Runs the job the way the queue does (a defer runs again after its delay) until it is done. */
async function runUntilDone(w: World, max = 60): Promise<{ code: string; runs: number }> {
  for (let runs = 1; runs <= max; runs += 1) {
    const result = await runR1MeetVideoFetch(w.deps, SESSION);
    if (result.outcome === 'done') return { code: result.code, runs };
    w.advance(result.delaySeconds * 1000);
  }
  throw new Error('the job never finished');
}

function storedMixed(w: World, classifiedBy: string): void {
  expect(w.row).toMatchObject({ status: 'ready', key: KEY, content: 'mixed_multi', classified_by: classifiedBy, failure_reason: null });
  expect(w.download.urls.filter((url) => url === RECALL_URL).length).toBeGreaterThanOrEqual(1);
}

describe('the waits never spend the row\'s claims', () => {
  it(`the parts list still being made for ${R1_MEET_VIDEO_MAX_ATTEMPTS + 8} runs, real time passing: the row keeps its claims, then the video is stored`, async () => {
    const w = createCandidateLaneWorld();
    w.separate.list = { count: 0, status: 'processing', downloadUrl: null, format: 'mp4' };
    for (let n = 0; n < R1_MEET_VIDEO_MAX_ATTEMPTS + 8; n += 1) {
      const result = await runR1MeetVideoFetch(w.deps, SESSION);
      expect(result, `run ${n + 1}`).toEqual({ outcome: 'defer', code: 'parts_pending', delaySeconds: R1_MEET_VIDEO_WAIT_SECONDS });
      expect(w.row.status).toBe('awaiting');
      expect(w.row.attempts).toBe(0);
      w.advance(R1_MEET_VIDEO_WAIT_SECONDS * 1000);
    }
    w.separate.list = { count: 1, status: 'done', downloadUrl: PARTS_URL, format: 'mp4' };
    expect(await runR1MeetVideoFetch(w.deps, SESSION)).toEqual({ outcome: 'done', code: 'stored' });
    expect(w.row).toMatchObject({ status: 'ready', key: KEY, content: 'mixed_single' });
  });

  it('the booking read failing again and again spends no claim either', async () => {
    const w = createCandidateLaneWorld();
    const real = w.jobsStore.booking;
    let failures = R1_MEET_VIDEO_MAX_ATTEMPTS + 4;
    w.jobsStore.booking = async (id) => {
      if (failures > 0) { failures -= 1; throw new Error('r1_integrity_db_error'); }
      return real(id);
    };
    const { code, runs } = await runUntilDone(w);
    expect(code).toBe('stored');
    expect(runs).toBe(R1_MEET_VIDEO_MAX_ATTEMPTS + 5);
    expect(w.row.attempts).toBe(1);
  });

  it('the worker audio still being finalized for many runs spends no claim, then the composite is made', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.map.push({ participantId: 105, role: 'other', decidedBy: 'rule', at: new Date(T0 + 60_000).toISOString() });
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 105 }]);
    w.watcher.captureHeldBy = null;
    w.recording.value = { ...w.recording.value!, status: 'finishing' };
    for (let n = 0; n < R1_MEET_VIDEO_MAX_ATTEMPTS + 3; n += 1) {
      expect((await runR1MeetVideoFetch(w.deps, SESSION)).code, `run ${n + 1}`).toBe('audio_pending');
      expect(w.row.attempts).toBe(0);
      w.advance(R1_MEET_VIDEO_WAIT_SECONDS * 1000);
    }
    w.recording.value = { ...w.recording.value!, status: 'ready' };
    w.watcher.composeScript.push('done');
    expect(await runUntilDone(w)).toMatchObject({ code: 'stored_composite' });
    expect(w.row.content).toBe('composite_source');
  });
});

describe('a read that keeps failing past the inputs\' 6 h', () => {
  it.each(['booking', 'candidateMap', 'recording'] as const)('%s read failing for 7 h: the mixed file, unclassified, one alert', async (which) => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.map.push({ participantId: 105, role: 'other', decidedBy: 'rule', at: new Date(T0 + 60_000).toISOString() });
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 105 }]);
    w.jobsStore[which] = async () => { throw new Error('r1_integrity_db_error'); };
    let runs = 0;
    let result = await runR1MeetVideoFetch(w.deps, SESSION);
    while (result.outcome === 'defer' && runs < 200) {
      expect(result.code).toBe('candidate_lane_unavailable');
      w.advance(result.delaySeconds * 1000);
      runs += 1;
      result = await runR1MeetVideoFetch(w.deps, SESSION);
    }
    expect(result).toEqual({ outcome: 'done', code: 'stored' });
    storedMixed(w, 'unclassified');
    expect(w.row.attempts).toBe(1);
    expect(fallbacks(w)).toEqual([{ error_category: R1_MEET_VIDEO_MIXED_FALLBACK, error_type: 'candidate_lane_unavailable' }]);
  });
});

describe('every way the candidate-only file cannot be made stores the mixed file instead', () => {
  it('the call cannot be classified (a malformed parts list, no map): mixed_multi, unclassified, one alert', async () => {
    const w = createCandidateLaneWorld();
    w.parts.json = Buffer.from('{not json', 'utf8');
    expect(await runUntilDone(w)).toMatchObject({ code: 'stored' });
    storedMixed(w, 'unclassified');
    expect(fallbacks(w)).toEqual([{ error_category: R1_MEET_VIDEO_MIXED_FALLBACK, error_type: 'parts_unavailable' }]);
  });

  it('a multi-person call whose candidate is unknown (two non-hosts, no map): mixed_multi from Recall\'s parts', async () => {
    const w = createCandidateLaneWorld();
    w.parts.json = partsJson([{ participantId: 3 }, { participantId: 4 }]);
    expect(await runUntilDone(w)).toMatchObject({ code: 'stored' });
    storedMixed(w, 'recall_parts');
    expect(fallbacks(w)).toEqual([{ error_category: R1_MEET_VIDEO_MIXED_FALLBACK, error_type: 'candidate_unknown' }]);
  });

  it('a multi-person call with no watcher configured: mixed_multi, nothing uploaded for a compose', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.map.push({ participantId: 105, role: 'other', decidedBy: 'rule', at: new Date(T0 + 60_000).toISOString() });
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 105 }]);
    w.watcher.configured = false;
    expect(await runUntilDone(w)).toMatchObject({ code: 'stored' });
    storedMixed(w, 'candidate_map');
    expect(w.watcher.composeBodies).toEqual([]);
    expect(fallbacks(w)).toEqual([{ error_category: R1_MEET_VIDEO_MIXED_FALLBACK, error_type: 'watcher_unconfigured' }]);
  });

  it('no worker audio to compose with: mixed_multi', async () => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.map.push({ participantId: 105, role: 'other', decidedBy: 'rule', at: new Date(T0 + 60_000).toISOString() });
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 105 }]);
    w.recording.value = null;
    expect(await runUntilDone(w)).toMatchObject({ code: 'stored' });
    storedMixed(w, 'candidate_map');
    expect(fallbacks(w)).toEqual([{ error_category: R1_MEET_VIDEO_MIXED_FALLBACK, error_type: 'no_audio' }]);
  });

  it.each([
    ['the watcher reports the compose failed', (w: World) => { w.watcher.composeScript.push('failed'); }, 'compose_failed'],
    ['the watcher stays busy past every poll', (_w: World) => undefined, 'compose_timeout'],
    ['the watcher refuses the job', (w: World) => { w.watcher.startError.push('http_4xx'); }, 'compose_refused'],
  ])('%s: the upload aborted, then the mixed file stored as mixed_multi', async (_name, arrange, reason) => {
    const w = createCandidateLaneWorld({ integrity: 'staff', postcall: 'off' });
    w.map.push({ participantId: 101, role: 'candidate', decidedBy: 'rule', at: new Date(T0).toISOString() });
    w.map.push({ participantId: 105, role: 'other', decidedBy: 'rule', at: new Date(T0 + 60_000).toISOString() });
    w.parts.json = partsJson([{ participantId: 101 }, { participantId: 105 }]);
    w.watcher.captureHeldBy = null;
    arrange(w);
    expect(await runUntilDone(w)).toMatchObject({ code: 'stored' });
    storedMixed(w, 'candidate_map');
    expect(fallbacks(w)).toEqual([{ error_category: R1_MEET_VIDEO_MIXED_FALLBACK, error_type: reason }]);
    // The composite's multipart upload is gone; the object at the key is Recall's mixed file.
    expect(w.r2.openUploadIds()).toEqual([]);
    expect(w.r2.getBytes(KEY).equals(w.download.bytes)).toBe(true);
    expect(w.row.attempts).toBeLessThanOrEqual(2);
  });

  it('the parts list never comes within 6 h of Recall\'s recording start: the mixed file, unclassified', async () => {
    const w = createCandidateLaneWorld();
    w.separate.list = { count: 0, status: 'processing', downloadUrl: null, format: 'mp4' };
    expect((await runR1MeetVideoFetch(w.deps, SESSION)).code).toBe('parts_pending');
    // Recall's recording started at T0; the world's clock is at T0 + 1 h.
    w.advance(5 * 60 * 60 * 1000);
    expect(await runUntilDone(w)).toMatchObject({ code: 'stored' });
    storedMixed(w, 'unclassified');
    expect(fallbacks(w)).toEqual([{ error_category: R1_MEET_VIDEO_MIXED_FALLBACK, error_type: 'parts_unavailable' }]);
  });
});
