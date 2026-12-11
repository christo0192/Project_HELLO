/**
 * M044 A4: what the integrity internal routes (routes/r1-integrity.ts) do for the after-call pass and
 * pinning, against the A2 in-memory store and an in-memory job registry (support/r1-integrity-jobs-fake.ts):
 *  - ruling R15: a post-call flag is accepted only for a registered, RUNNING post-call job of the same
 *    booking (else 409 unknown_job), never asks Lexy, and is idempotent on its detection id;
 *  - design 1.8 reconciliation: the same rule overlapping or within 10 s of a live flag is one episode
 *    (the link once, `confirmed`), a post-call-only episode is its own flag, a retry's duplicate answers
 *    the earlier post-call flag;
 *  - ruling R21: a post-call flag may have no participant; its stills come with epoch 0 and the job id;
 *  - contracts 1.8 R36: `stills: false` only for a detection folded into a flag without being recorded;
 *  - ruling R24: three more health counters;
 *  - pinning (R1_MEET_PIN_CANDIDATE): the first candidate of a live bot, once, never awaited.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createR1IntegrityInternalRouter } from '../routes/r1-integrity.js';
import { RecallError } from '../integrations/recall/errors.js';
import { pinR1IntegrityCandidate, r1MeetPinCandidateSwitch } from '../lib/r1/meet/integrity/pin.js';
import { r1PostCallSameEpisode } from '../lib/r1/meet/integrity/postcall.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';
import { createFakeJobs } from './support/r1-integrity-jobs-fake.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';

const SECRET = 'w'.repeat(40);
const WATCHER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-14T11:30:00.000Z');
const BOOKING = liveBooking({ status: 'completed' });
const JOB = '7d000000-0000-4000-8000-0000000000f1';
const LIVE_DET = '7d000000-0000-4000-8000-0000000000d1';
const PC_DET = '7d000000-0000-4000-8000-0000000000e1';

let fake: FakeIntegrity;
let jobs: ReturnType<typeof createFakeJobs>;
let env: NodeJS.ProcessEnv;
let push: ReturnType<typeof vi.fn>;
let pin: ReturnType<typeof vi.fn>;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

function app() {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: fake.store,
    push: push as never,
    participantEvents: async () => [],
    env,
    now: () => NOW,
    log: log as never,
    workerAuth: (_req, _res, next) => next(),
    recordingConfig: () => ({ enabled: true, status: 'enabled', s3: { bucket: 'ik-r1-recordings' } }) as unknown as R1RecordingConfig,
    objectStore: () => ({ presignPut: async (key: string) => `https://r2.example.test/${key}?sig=secret`, head: async () => null } as unknown as R1ObjectStore),
    jobs: jobs.store,
    pin: pin as never,
  }));
  return server;
}

function postCallFlag(overrides: Record<string, unknown> = {}) {
  return {
    booking_id: BOOKING.id, epoch: 0, origin: 'post_call', job_id: JOB, detection_id: PC_DET,
    rule_id: 'face_absent', rule_version: 'r1-integrity-v1', engine: 'pb', participant_role: 'candidate', participant_id: 101,
    started_at: '2026-12-14T10:44:58.000Z', ended_at: '2026-12-14T10:45:20.000Z',
    measured: { absent_ratio: 0.97 }, thresholds: { absent_s: 5 }, vlm_verdict: null,
    ...overrides,
  };
}

async function registerJob(overrides: Partial<{ status: 'running' | 'done' | 'failed'; kind: 'post_call' | 'compose'; bookingId: string }> = {}): Promise<void> {
  await jobs.store.register({ id: JOB, kind: overrides.kind ?? 'post_call', bookingId: overrides.bookingId ?? BOOKING.id, sessionId: BOOKING.sessionId!,
    roundId: BOOKING.roundId!, attempt: 1, machineId: null, withVideo: true, startedAt: '2026-12-14T11:20:00.000Z' });
  if (overrides.status !== undefined && overrides.status !== 'running') {
    await jobs.store.finish(JOB, { status: overrides.status, error: overrides.status === 'failed' ? 'watcher_failed' : null }, '2026-12-14T11:25:00.000Z');
  }
}

/** A live flag stored the way the live route stores it. */
async function liveFlag(startedAt: string, endedAt: string | null, detection = LIVE_DET, ruleId = 'face_absent'): Promise<string> {
  const stored = await fake.store.insertFlag({
    sessionId: BOOKING.sessionId!, roundId: BOOKING.roundId!, bookingId: BOOKING.id, origin: 'live', detectionId: detection, epoch: null,
    ruleId: ruleId as never, ruleVersion: 'r1-integrity-v1', engine: 'pb', participantRole: 'candidate', participantId: 101, mode: 'on',
    startedAt, endedAt, measured: {}, thresholds: {}, vlmVerdict: null,
  });
  if (!('flag' in stored)) throw new Error('not stored');
  return stored.flag.id;
}

beforeEach(() => {
  fake = createFakeIntegrity();
  fake.bookings.set(BOOKING.id, BOOKING);
  fake.recordings.set(BOOKING.sessionId!, { status: 'ready', deleteRequested: false, bucket: 'ik-r1-recordings', prefix: `r1/${BOOKING.roundId}/${BOOKING.sessionId}/` });
  jobs = createFakeJobs(fake);
  env = { R1_MEET_INTEGRITY: 'on', R1_INTEGRITY_SERVICE_SECRET: SECRET };
  push = vi.fn(async () => 'ok' as const);
  pin = vi.fn(async () => 'pinned');
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
});

describe('ruling R15: post-call flags only from a registered, running post-call job', () => {
  it('no such job, a finished job, a compose job, another booking\'s job: 409 unknown_job, nothing stored', async () => {
    const send = () => request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect((await send()).body).toEqual({ error: 'unknown_job' });
    for (const variant of [{ status: 'done' as const }, { status: 'failed' as const }, { kind: 'compose' as const }, { bookingId: '7d000000-0000-4000-8000-0000000000b9' }]) {
      jobs = createFakeJobs(fake);
      await registerJob(variant);
      const res = await send();
      expect(res.status, JSON.stringify(variant)).toBe(409);
      expect(res.body).toEqual({ error: 'unknown_job' });
    }
    expect(fake.flags).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it('a post-call-only episode is a new post_call flag; Lexy is never asked; the same detection again answers the same flag', async () => {
    await registerJob();
    const first = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ flag_id: fake.flags[0]!.id, flag8: fake.flags[0]!.flag8, lexy: 'none' });
    expect(fake.flags[0]).toMatchObject({ origin: 'post_call', epoch: null, mode: 'on', sessionId: BOOKING.sessionId });
    const again = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(again.body).toEqual(first.body);
    expect(fake.flags).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
  });

  it('a post-call flag for an erased attempt: 409 erased', async () => {
    await registerJob();
    fake.erased.add(BOOKING.sessionId!);
    expect((await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag())).body).toEqual({ error: 'erased' });
  });

  it('ruling R21: a post-call flag may have no participant id (a live one still must)', async () => {
    await registerJob();
    expect((await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag({ participant_id: null }))).status).toBe(200);
    expect(fake.flags[0]!.participantId).toBeNull();
    const live = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag({ origin: 'live', epoch: 1, job_id: undefined, participant_id: null }));
    expect(live.body).toEqual({ error: 'invalid_request', field: 'participant_id' });
  });
});

describe('design 1.8: reconciliation with the live flags', () => {
  it('overlapping a live flag of the same rule: one episode (the link once, confirmed), the live flag answers', async () => {
    await registerJob();
    const id = await liveFlag('2026-12-14T10:45:00.000Z', '2026-12-14T10:45:30.000Z');
    const res = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(res.body).toMatchObject({ flag_id: id, lexy: 'none' });
    expect(fake.flags).toHaveLength(1);
    expect(jobs.post(fake.flags[0]!)).toMatchObject({ postCallDetectionId: PC_DET, postCallStatus: 'confirmed' });
    // Idempotent.
    expect((await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag())).body.flag_id).toBe(id);
  });

  it('within 10 s of a live flag is the same episode; 11 s apart, or another rule, is not', async () => {
    expect(r1PostCallSameEpisode({ start: 0, end: 1000 }, { start: 11_000, end: 12_000 })).toBe(true);
    expect(r1PostCallSameEpisode({ start: 0, end: 1000 }, { start: 11_001, end: 12_000 })).toBe(false);
    await registerJob();
    await liveFlag('2026-12-14T10:44:00.000Z', '2026-12-14T10:44:48.000Z');
    await liveFlag('2026-12-14T10:44:00.000Z', '2026-12-14T10:46:00.000Z', '7d000000-0000-4000-8000-0000000000d2', 'faces_multiple');
    const near = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(near.body.flag_id).toBe(fake.flags[0]!.id);
    const far = await request(app()).post('/v1/flags').set(WATCHER)
      .send(postCallFlag({ detection_id: '7d000000-0000-4000-8000-0000000000e2', started_at: '2026-12-14T10:50:00.000Z', ended_at: '2026-12-14T10:50:30.000Z' }));
    expect(far.body.flag_id).not.toBe(fake.flags[0]!.id);
    expect(fake.flags.map((f) => f.origin)).toEqual(['live', 'live', 'post_call']);
    expect(jobs.post(fake.flags[1]!).postCallStatus).toBe('none'); // the other rule is untouched
  });

  it('one post-call episode across two live flags: the best overlap takes the link, the other is confirmed too', async () => {
    await registerJob();
    const a = await liveFlag('2026-12-14T10:44:50.000Z', '2026-12-14T10:45:00.000Z');
    const b = await liveFlag('2026-12-14T10:45:02.000Z', '2026-12-14T10:45:25.000Z', '7d000000-0000-4000-8000-0000000000d3');
    const res = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(res.body.flag_id).toBe(b);
    expect(jobs.post(fake.flags.find((f) => f.id === b)!)).toMatchObject({ postCallDetectionId: PC_DET, postCallStatus: 'confirmed' });
    expect(jobs.post(fake.flags.find((f) => f.id === a)!)).toMatchObject({ postCallDetectionId: null, postCallStatus: 'confirmed' });
  });

  it('a later try\'s duplicate of a stored post-call episode answers that flag', async () => {
    await registerJob();
    const first = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    const retry = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag({ detection_id: '7d000000-0000-4000-8000-0000000000e3' }));
    expect(retry.body.flag_id).toBe(first.body.flag_id);
    expect(fake.flags).toHaveLength(1);
  });

  it('a live flag\'s detection id reused as a post-call one is refused', async () => {
    await registerJob();
    await liveFlag('2026-12-14T10:00:00.000Z', null);
    const res = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag({ detection_id: LIVE_DET, rule_id: 'faces_multiple' }));
    expect(res.body).toEqual({ error: 'invalid_request', field: 'detection_id' });
  });
});

describe('ruling R21: stills of post-call flags', () => {
  const still = (overrides: Record<string, unknown> = {}) => ({ booking_id: BOOKING.id, epoch: 0, job_id: JOB, detection_id: PC_DET, n: 1, bytes: 1000, sha256: 'a'.repeat(64), ...overrides });

  it('accepted with epoch 0 and the job id, for a detection that job\'s attempt stored (its own flag or the linked live one)', async () => {
    await registerJob();
    await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    const own = await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still());
    expect(own.status).toBe(200);
    expect(own.body.put_url).toContain(`/integrity/${fake.flags[0]!.id}-1.jpg`);

    const id = await liveFlag('2026-12-14T10:50:00.000Z', '2026-12-14T10:50:30.000Z', '7d000000-0000-4000-8000-0000000000d4');
    await request(app()).post('/v1/flags').set(WATCHER)
      .send(postCallFlag({ detection_id: '7d000000-0000-4000-8000-0000000000e4', started_at: '2026-12-14T10:50:05.000Z', ended_at: '2026-12-14T10:50:20.000Z' }));
    const linked = await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still({ detection_id: '7d000000-0000-4000-8000-0000000000e4' }));
    expect(linked.body.put_url).toContain(`/integrity/${id}-1.jpg`);
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])).not.toContain('sig=');
  });

  it('refused: no running job (409 unknown_job), an unknown detection (404), epoch 0 without a job or a job with a live epoch (400)', async () => {
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still())).body).toEqual({ error: 'unknown_job' });
    await registerJob();
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still())).status).toBe(404);
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still({ job_id: undefined }))).body)
      .toEqual({ error: 'invalid_request', field: 'job_id' });
    expect((await request(app()).post('/v1/flags/still-done').set(WATCHER).send({ booking_id: BOOKING.id, epoch: 1, job_id: JOB, detection_id: PC_DET, n: 1 })).body)
      .toEqual({ error: 'invalid_request', field: 'job_id' });
    // A live detection is not a post-call one: the post-call path never reaches live-only flags.
    await liveFlag('2026-12-14T10:00:00.000Z', null);
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still({ detection_id: LIVE_DET }))).status).toBe(404);
  });
});

describe('contracts 1.8 R36: stills false only for a detection the flag does not record', () => {
  const still = (detection: string) => ({ booking_id: BOOKING.id, epoch: 0, job_id: JOB, detection_id: detection, n: 1, bytes: 1000, sha256: 'a'.repeat(64) });
  const SECOND = '7d000000-0000-4000-8000-0000000000e5';

  it('the live[0] fallback (every matching live flag already carries another detection): stills false; nothing else changes', async () => {
    await registerJob();
    const id = await liveFlag('2026-12-14T10:45:00.000Z', '2026-12-14T10:45:30.000Z');
    const first = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ flag_id: id, flag8: fake.flags[0]!.flag8, lexy: 'none' });
    const second = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag({ detection_id: SECOND, started_at: '2026-12-14T10:45:10.000Z' }));
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ flag_id: id, flag8: fake.flags[0]!.flag8, lexy: 'none', stills: false });
    // What is stored and linked is unchanged: the first detection keeps the link, no new flag.
    expect(fake.flags).toHaveLength(1);
    expect(jobs.post(fake.flags[0]!)).toMatchObject({ postCallDetectionId: PC_DET, postCallStatus: 'confirmed' });
    // The still routes are unchanged: the recorded detection's stills are accepted, the other is 404.
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still(PC_DET))).status).toBe(200);
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still(SECOND))).status).toBe(404);
    // The same unrecorded detection again: the same answer.
    expect((await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag({ detection_id: SECOND, started_at: '2026-12-14T10:45:10.000Z' }))).body)
      .toEqual(second.body);
  });

  it('an earlier post-call flag of the same rule and episode: stills false', async () => {
    await registerJob();
    const first = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(first.body).not.toHaveProperty('stills');
    const retry = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag({ detection_id: SECOND }));
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ ...first.body, stills: false });
    expect(fake.flags).toHaveLength(1);
    expect(fake.flags[0]).toMatchObject({ origin: 'post_call', detectionId: PC_DET });
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still(SECOND))).status).toBe(404);
  });

  it('a linked live flag, a new post-call flag and the idempotent repeat of a recorded detection carry no stills field', async () => {
    await registerJob();
    await liveFlag('2026-12-14T10:45:00.000Z', '2026-12-14T10:45:30.000Z');
    const linked = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(linked.body).not.toHaveProperty('stills');
    expect((await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag())).body).not.toHaveProperty('stills');
    const made = await request(app()).post('/v1/flags').set(WATCHER)
      .send(postCallFlag({ detection_id: SECOND, started_at: '2026-12-14T10:50:00.000Z', ended_at: '2026-12-14T10:50:30.000Z' }));
    expect(made.status).toBe(200);
    expect(made.body).not.toHaveProperty('stills');
    expect(fake.flags.map((f) => f.origin)).toEqual(['live', 'post_call']);
    const repeat = await request(app()).post('/v1/flags').set(WATCHER)
      .send(postCallFlag({ detection_id: SECOND, started_at: '2026-12-14T10:50:00.000Z', ended_at: '2026-12-14T10:50:30.000Z' }));
    expect(repeat.body).toEqual(made.body);
    expect(repeat.body).not.toHaveProperty('stills');
  });
});

describe('R36 under a re-sent flag: a recorded detection never reads stills false', () => {
  /**
   * The watcher re-sends POST /flags after its 10 s timeout while the first copy is still running. Copy
   * A links the live flag to detection D and its answer is lost; copy B read the session's flags before
   * A's link, so its link attempt fails (already linked, or the detection's unique link clashes) and it
   * reaches the fallback. D IS recorded: B must answer that flag without `stills: false`.
   */
  async function resend(liveFlags: number): Promise<{ first: request.Response; second: request.Response; linked: string }> {
    await registerJob();
    await liveFlag('2026-12-14T10:44:50.000Z', '2026-12-14T10:45:00.000Z');
    if (liveFlags > 1) await liveFlag('2026-12-14T10:45:02.000Z', '2026-12-14T10:45:25.000Z', '7d000000-0000-4000-8000-0000000000d3');
    const stale = await jobs.store.sessionFlags(BOOKING.sessionId!); // copy B's snapshot, before copy A
    const first = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag()); // copy A
    const real = jobs.store.sessionFlags.bind(jobs.store);
    let reads = 0;
    jobs.store.sessionFlags = async (sessionId) => (reads++ === 0 ? stale : real(sessionId));
    const second = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag()); // copy B
    const linked = fake.flags.find((f) => jobs.post(f).postCallDetectionId === PC_DET)!.id;
    return { first, second, linked };
  }

  it('one live flag: copy B answers the linked flag with no stills field', async () => {
    const { first, second, linked } = await resend(1);
    expect(first.body).toEqual({ flag_id: linked, flag8: fake.flags.find((f) => f.id === linked)!.flag8, lexy: 'none' });
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(second.body).not.toHaveProperty('stills');
    // the stills the watcher keeps are accepted
    const still = { booking_id: BOOKING.id, epoch: 0, job_id: JOB, detection_id: PC_DET, n: 1, bytes: 1000, sha256: 'a'.repeat(64) };
    expect((await request(app()).post('/v1/flags/still-url').set(WATCHER).send(still)).status).toBe(200);
  });

  it('two live flags (the second link clashes on the detection): copy B answers the linked flag with no stills field', async () => {
    const { first, second, linked } = await resend(2);
    expect(second.status).toBe(200);
    expect(second.body.flag_id).toBe(linked);
    expect(second.body).toEqual(first.body);
    expect(second.body).not.toHaveProperty('stills');
    expect(fake.flags.filter((f) => jobs.post(f).postCallDetectionId === PC_DET)).toHaveLength(1);
  });

  it('the genuine fallback (the live flag carries ANOTHER detection) still answers stills false', async () => {
    await registerJob();
    const id = await liveFlag('2026-12-14T10:45:00.000Z', '2026-12-14T10:45:30.000Z');
    await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    const other = await request(app()).post('/v1/flags').set(WATCHER)
      .send(postCallFlag({ detection_id: '7d000000-0000-4000-8000-0000000000e6', started_at: '2026-12-14T10:45:10.000Z' }));
    expect(other.body).toMatchObject({ flag_id: id, stills: false });
  });

  it('a re-sent post-call-only detection (copy B misses copy A\'s insert) answers the same flag with no stills field', async () => {
    await registerJob();
    const stale = await jobs.store.sessionFlags(BOOKING.sessionId!);
    const first = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    const real = jobs.store.sessionFlags.bind(jobs.store);
    let reads = 0;
    jobs.store.sessionFlags = async (sessionId) => (reads++ === 0 ? stale : real(sessionId));
    const second = await request(app()).post('/v1/flags').set(WATCHER).send(postCallFlag());
    expect(second.body).toEqual(first.body);
    expect(second.body).not.toHaveProperty('stills');
    expect(fake.flags).toHaveLength(1);
  });
});

describe('ruling R24: the vision-AI health counters', () => {
  it('vlm_calls, vlm_fallbacks and vlm_tokens_in are accepted, bounded and kept', async () => {
    const live = liveBooking();
    fake.bookings.set(live.id, live);
    await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: live.id, new_socket: true });
    const body = { booking_id: live.id, epoch: 1, vlm_calls: 12, vlm_fallbacks: 1, vlm_tokens_in: 3_600_000 };
    expect((await request(app()).post('/v1/health').set(WATCHER).send(body)).body).toEqual({ ok: true });
    expect(fake.health.get(`${live.id}:1`)).toMatchObject({ vlm_calls: 12, vlm_fallbacks: 1, vlm_tokens_in: 3_600_000 });
    expect((await request(app()).post('/v1/health').set(WATCHER).send({ ...body, vlm_calls: -1 })).body).toEqual({ error: 'invalid_request', field: 'vlm_calls' });
    expect((await request(app()).post('/v1/health').set(WATCHER).send({ ...body, vlm_tokens_in: 1.5 })).body).toEqual({ error: 'invalid_request', field: 'vlm_tokens_in' });
  });
});

describe('pinning (R1_MEET_PIN_CANDIDATE, off until Recall confirms it in writing)', () => {
  const LIVE = liveBooking();
  const mapRow = (overrides: Record<string, unknown> = {}) => ({ booking_id: LIVE.id, epoch: 1, participant_id: 101, role: 'candidate', decided_by: 'rule', at: '2026-12-14T10:31:00.000Z', ...overrides });
  beforeEach(async () => {
    fake.bookings.set(LIVE.id, LIVE);
    await request(app()).post('/v1/bind').set(WATCHER).send({ booking_id: LIVE.id, new_socket: true });
  });

  it('off (unset, off, or anything else): never pinned', async () => {
    for (const value of [undefined, 'off', 'yes']) {
      env = { ...env, R1_MEET_PIN_CANDIDATE: value };
      fake.candidates.length = 0;
      await request(app()).post('/v1/candidate-map').set(WATCHER).send(mapRow());
    }
    expect(pin).not.toHaveBeenCalled();
    expect(log.error.mock.calls.map((c) => c[0])).toContainEqual({ error_category: 'r1_meet_pin_candidate_invalid' });
  });

  it('on: the first candidate of the bot is pinned once; later rows never pin again', async () => {
    env = { ...env, R1_MEET_PIN_CANDIDATE: 'on' };
    await request(app()).post('/v1/candidate-map').set(WATCHER).send(mapRow({ participant_id: 105, role: 'other' }));
    expect(pin).not.toHaveBeenCalled();
    await request(app()).post('/v1/candidate-map').set(WATCHER).send(mapRow());
    expect(pin).toHaveBeenCalledTimes(1);
    expect(pin).toHaveBeenCalledWith(LIVE.recallBotId, 101);
    await request(app()).post('/v1/candidate-map').set(WATCHER).send(mapRow({ participant_id: 120, at: '2026-12-14T10:40:00.000Z' }));
    expect(pin).toHaveBeenCalledTimes(1);
  });

  it('a pin that fails never affects the answer', async () => {
    env = { ...env, R1_MEET_PIN_CANDIDATE: 'on' };
    pin = vi.fn(async () => { throw new Error('boom'); });
    expect((await request(app()).post('/v1/candidate-map').set(WATCHER).send(mapRow())).body).toEqual({ ok: true });
  });

  it('pinR1IntegrityCandidate: at most two retries, only for a retriable failure; closed words only', async () => {
    const warn = vi.fn();
    const plog = { info: vi.fn(), warn, error: vi.fn() };
    const failing = vi.fn(async () => { throw new RecallError('http_server_error', { operation: 'bot.pin_participant', httpStatus: 503, retriable: true }); });
    expect(await pinR1IntegrityCandidate({ recall: () => ({ pinParticipant: failing }), log: plog, sleep: async () => undefined }, LIVE.recallBotId!, 101)).toBe('failed');
    expect(failing).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls.map((c) => c[0])).toEqual(Array(3).fill({ error_category: 'r1_integrity_pin_failed', error_type: 'http_server_error_503' }));
    const refused = vi.fn(async () => { throw new RecallError('bad_request', { operation: 'bot.pin_participant', httpStatus: 400 }); });
    expect(await pinR1IntegrityCandidate({ recall: () => ({ pinParticipant: refused }), log: plog, sleep: async () => undefined }, LIVE.recallBotId!, 101)).toBe('failed');
    expect(refused).toHaveBeenCalledTimes(1);
    const fine = vi.fn(async () => undefined);
    expect(await pinR1IntegrityCandidate({ recall: () => ({ pinParticipant: fine }), log: plog }, LIVE.recallBotId!, 101)).toBe('pinned');
    expect(await pinR1IntegrityCandidate({ recall: () => null, log: plog }, LIVE.recallBotId!, 101)).toBe('unconfigured');
    expect(r1MeetPinCandidateSwitch({ R1_MEET_PIN_CANDIDATE: ' ON ' })).toEqual({ on: true, invalid: false });
  });
});
