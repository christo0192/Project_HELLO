/**
 * M044 B5: the REHEARSAL of the two halves of the Meet integrity watcher, before their first real call.
 *
 * The REAL watcher process (`python -m r1_watch`, real engines: MediaPipe face analysis and Silero VAD,
 * real H.264 decoding, its real outbox and API client) talks over real HTTP on loopback to the REAL
 * internal router (`createR1IntegrityInternalRouter`, its strict wire schemas, auth, epoch fence, ask
 * gate, still verification and post-call job checks) over the in-memory store the route tests use
 * (support/r1-integrity-fake-store.ts). The API's real watcher clients (watch-client.ts) call the
 * watcher's inbound routes the other way: wake, ready, the capture status (R23), the post-call job (4.4)
 * and the compose job (4.5), and the API's own parsers read the watcher's answers.
 *
 * OPT-IN: skipped unless `R1_WATCH_REHEARSAL_PYTHON` names a Python with the watcher's requirements and
 * `R1_WATCH_REHEARSAL_MODELS` (or `R1_WATCH_TEST_MODEL_DIR`) the folder holding `face_landmarker.task`,
 * `blaze_face_short_range.tflite` and `silero_vad.onnx`. The face-identity engines are off
 * (`R1_WATCH_IDENTITY=off`): their 260 MB model is not needed for the wire.
 *
 *   R1_WATCH_REHEARSAL_PYTHON=<venv>/python R1_WATCH_REHEARSAL_MODELS=<models> \
 *     node node_modules/vitest/vitest.mjs run src/__tests__/r1-integrity-watcher-rehearsal.test.ts
 *
 * Everything is synthetic (drawn cartoon faces that MediaPipe's detector finds, tones): the call is made
 * by `app/r1-watch/tools/rehearsal_call.py`. Secrets are throwaway values made here. Nothing leaves
 * loopback. The evaluation-capture setting is the Monday one: `R1_MEET_INTEGRITY=staff` with a
 * staff-trial booking (mode `on`, `capture: true`).
 *
 * The bar: every request the watcher made is ACCEPTED (per route: no 400, no 401/403, no 404, no 5xx,
 * and no 409 except `stale_epoch` for a write that carried an epoch older than the booking's current
 * one), and the store holds what the call should have left. The status-code table is printed.
 *
 * The watcher runs with its DEFAULTS, health extras included (contracts v1.7 R30/R34/R35, accepted by
 * the API since migration 0176).
 *
 * Contracts v1.8 R36: a later post-call try on an attempt whose episodes already have post-call flags
 * is answered `stills: false` for each of them; the watcher must then make no still request for those
 * detections, and no still request at all may be answered 404 (Finding B of the first rehearsal).
 * The per-route status table is printed when the run ends, whatever its outcome.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createR1IntegrityInternalRouter } from '../routes/r1-integrity.js';
import { createFakeIntegrity, liveBooking, type FakeIntegrity } from './support/r1-integrity-fake-store.js';
import { createFakeJobs } from './support/r1-integrity-jobs-fake.js';
import { recordingPrefix } from '../lib/r1/recording/keys.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';
import {
  createR1WatchClient,
  createR1WatchJobsClient,
  r1WatchSocketUrl,
  type R1ComposeStatus,
  type R1PostcallRequest,
  type R1PostcallStatus,
  type R1WatchFetch,
  type R1WatchJobsClient,
} from '../lib/r1/meet/integrity/watch-client.js';
import { R1_COMPOSE_PART_BYTES, R1_COMPOSE_PART_URLS, R1_WATCH_LINK_TTL_SEC } from '../lib/r1/meet/integrity/recording-lane.js';
import { r1IntegrityRulesForWatcher, resolveR1IntegrityRules } from '../lib/r1/meet/integrity/rules.js';

const PYTHON = process.env.R1_WATCH_REHEARSAL_PYTHON ?? '';
const MODELS = process.env.R1_WATCH_REHEARSAL_MODELS ?? process.env.R1_WATCH_TEST_MODEL_DIR ?? '';
const ENABLED = PYTHON !== '' && MODELS !== '';

const WATCH_DIR = fileURLToPath(new URL('../../../r1-watch/', import.meta.url));
const API_BASE = '/api/internal/r1/integrity/v1';
const BUCKET = 'rehearsal-bucket';
const BOT_PID = 100;
const CANDIDATE_PID = 101;

const BOOKING = randomUUID();
const BOT = randomUUID();
const SESSION = randomUUID();
const ROUND = randomUUID();
/**
 * Two more attempts' ids for the post-call jobs on Recall's parts and on the composite. The recording
 * lane runs ONE post-call job per attempt once it is done (recording-lane.ts drivePostcall), so each of
 * those shapes gets an attempt of its own with no live flags: its episodes become post-call flags.
 */
const SESSION_B = randomUUID();
const ROUND_B = randomUUID();
const SESSION_C = randomUUID();
const ROUND_C = randomUUID();

/** Throwaway secrets (never real ones): printable, no whitespace, 32+ characters. */
const secret = (): string => randomBytes(30).toString('base64url');
const SERVICE_SECRET = secret();
const INBOUND_SECRET = secret();
const WORKER_SECRET = secret();
const RECALL_SECRET = `whsec_${randomBytes(32).toString('base64')}`;

interface Call {
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly answer: unknown;
  /** The booking's lease epoch when the answer was sent. */
  readonly leaseEpoch: number | null;
}

interface StoredObject {
  bytes: Buffer;
  contentType: string | null;
}

let tmp = '';
let apiServer: HttpServer | null = null;
let apiPort = 0;
let watchPort = 0;
let watcher: ChildProcess | null = null;
let watcherExit: number | null = null;
const watcherOut: string[] = [];
const watcherErr: string[] = [];
const children = new Set<ChildProcess>();
const calls: Call[] = [];
const pushes: { sessionId: string; attributes: Readonly<Record<string, string>> }[] = [];
const objects = new Map<string, StoredObject>();
/** Content types the stand-in store signed into each presigned whole-object PUT. */
const signedPut = new Map<string, string>();
const uploads = new Map<string, { key: string; parts: Map<number, { bytes: Buffer; etag: string }> }>();
let fake: FakeIntegrity;
let jobsFake: ReturnType<typeof createFakeJobs>;
/** What the driver reported for each call: its media clock start and length. */
const callSpans: { t0: number; seconds: number }[] = [];
const postcallAnswers: { label: string; status: R1PostcallStatus }[] = [];
let composeAnswer: R1ComposeStatus | null = null;
let composeFacts: { content: string; webcamS: number; cameraOnS: number } | null = null;
/** GETs the stand-in store served, by object key (the watcher's downloads). */
const storeGets = new Map<string, number>();
type R1PostcallRequestInputs = R1PostcallRequest['candidate_only_inputs'];

// ── small helpers ───────────────────────────────────────────────────────────

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** The watcher's last JSON log lines (its logs carry no ids, secrets or URLs; the engines' chatter is left out). */
function watcherLogTail(lines = 40): string {
  return (watcherOut.join('') + watcherErr.join('')).split(/\r?\n/).filter((l) => l.startsWith('{')).slice(-lines).join('\n');
}

async function until<T>(what: string, probe: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value;
    if (watcherExit !== null) throw new Error(`the watcher exited (${watcherExit}) while waiting for: ${what}`);
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}\nwatcher log tail:\n${watcherLogTail()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The API's clients require https; on loopback the same URL is spoken as plain http. */
const loopbackFetch: R1WatchFetch = (url, init) => fetch(url.replace(/^https:\/\/127\.0\.0\.1:/, 'http://127.0.0.1:'), init as RequestInit) as never;

function storeUrl(key: string, query: Record<string, string>): string {
  const q = new URLSearchParams({ ...query, sig: randomBytes(8).toString('hex') });
  return `http://127.0.0.1:${apiPort}/store/${encodeURIComponent(key)}?${q.toString()}`;
}

/** A local stand-in for the R2 bucket: presigned GET / PUT / part PUT, with the PUT's signed type checked. */
function objectStore(): R1ObjectStore {
  return {
    async createMultipart(key: string) {
      const id = randomUUID();
      uploads.set(id, { key, parts: new Map() });
      return id;
    },
    async presignPart(key: string, uploadId: string, part: number) {
      return storeUrl(key, { upload: uploadId, part: String(part) });
    },
    async presignPut(key: string, _ttl: number, contentType: string) {
      signedPut.set(key, contentType);
      return storeUrl(key, { put: '1' });
    },
    async presignGet(key: string) {
      return storeUrl(key, { get: '1' });
    },
    async head(key: string) {
      const object = objects.get(key);
      return object ? { bytes: object.bytes.length, etag: `"${createHash('md5').update(object.bytes).digest('hex')}"` } : null;
    },
    async read(key: string) {
      const object = objects.get(key);
      if (!object) throw new Error('not_found');
      return (async function* () { yield new Uint8Array(object.bytes); })();
    },
    async remove(keys: string[]) {
      for (const key of keys) objects.delete(key);
    },
  } as unknown as R1ObjectStore;
}

function spawnPython(args: readonly string[], env: Record<string, string>): ChildProcess {
  const child = spawn(PYTHON, [...args], { cwd: WATCH_DIR, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return child;
}

/** The variables a Python process needs on this platform, and nothing else of this shell's. */
function baseEnv(): Record<string, string> {
  const keep = ['PATH', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
    'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG'];
  const env: Record<string, string> = { PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' };
  for (const name of keep) {
    const value = process.env[name];
    if (typeof value === 'string') env[name] = value;
  }
  return env;
}

async function runTool(args: readonly string[], env: Record<string, string> = {}, timeoutMs = 120_000): Promise<Record<string, unknown>> {
  const child = spawnPython(['tools/rehearsal_call.py', ...args], { ...baseEnv(), ...env });
  let out = '';
  let err = '';
  child.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
  child.stderr!.on('data', (chunk: Buffer) => { err += chunk.toString('utf8'); });
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(null); }, timeoutMs);
    child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
  });
  if (code !== 0) {
    throw new Error(`rehearsal_call.py ${args[0]} failed (${code === null ? 'timed out' : String(code)}): ${err.slice(-2000)}\n`
      + `watcher log tail:\n${watcherLogTail()}`);
  }
  const line = out.trim().split(/\r?\n/).pop() ?? '{}';
  return JSON.parse(line) as Record<string, unknown>;
}

function routeOf(url: string): string {
  return url.split('?')[0]!.replace(API_BASE, '') || '/';
}

/** A request the watcher made that the contract does not expect to be refused. */
function unexpected(call: Call): boolean {
  if (call.status >= 200 && call.status < 300) return false;
  const error = (call.answer as { error?: unknown } | null)?.error;
  // An old socket's write after a newer socket took the booking over (contracts 3.1 and R27).
  if (call.status === 409 && error === 'stale_epoch' && typeof call.body.epoch === 'number'
      && call.leaseEpoch !== null && call.body.epoch < call.leaseEpoch) return false;
  return true;
}

function table(): string {
  const rows = new Map<string, Map<number, number>>();
  for (const call of calls) {
    const key = `${call.method} ${call.route}`;
    const byStatus = rows.get(key) ?? new Map<number, number>();
    byStatus.set(call.status, (byStatus.get(call.status) ?? 0) + 1);
    rows.set(key, byStatus);
  }
  return [...rows.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, byStatus]) => `${key.padEnd(32)} ${[...byStatus.entries()].map(([s, n]) => `${s} x${n}`).join(', ')}`)
    .join('\n');
}

function flagsOf(ruleId: string, epoch?: number) {
  return fake.flags.filter((f) => f.ruleId === ruleId && f.origin === 'live' && (epoch === undefined || f.epoch === epoch));
}

function wsUrl(): string {
  // The URL the API gives Recall (contracts 4.3, watch-client.ts), spoken as plain ws on loopback.
  return r1WatchSocketUrl(`wss://127.0.0.1:${watchPort}`, BOOKING).replace(/^wss:/, 'ws:');
}

function jobsClient(): R1WatchJobsClient {
  return createR1WatchJobsClient({
    env: () => ({ R1_WATCH_URL: `https://127.0.0.1:${watchPort}`, R1_WATCH_INBOUND_SECRET: INBOUND_SECRET }),
    fetch: loopbackFetch,
  });
}

async function poll<T extends { status: string }>(what: string, read: () => Promise<{ ok: true; value: T } | { ok: false; error: string }>, timeoutMs: number): Promise<T> {
  return until(what, async () => {
    const answer = await read();
    if (!answer.ok) throw new Error(`${what}: the API's client said ${answer.error}`);
    return answer.value.status === 'done' || answer.value.status === 'failed' ? answer.value : null;
  }, timeoutMs);
}

// ── the API half ────────────────────────────────────────────────────────────

async function startApi(): Promise<void> {
  fake = createFakeIntegrity();
  jobsFake = createFakeJobs(fake);
  const now = Date.now();
  fake.bookings.set(BOOKING, liveBooking({
    id: BOOKING,
    status: 'in_call',
    recallBotId: BOT,
    sessionId: SESSION,
    roundId: ROUND,
    staffTrial: true,
    videoSource: 'candidate',
    startAt: new Date(now - 5 * 60_000).toISOString(),
    endAt: new Date(now + 40 * 60_000).toISOString(),
  }));
  for (const [session, round] of [[SESSION, ROUND], [SESSION_B, ROUND_B], [SESSION_C, ROUND_C]] as const) {
    fake.recordings.set(session, { status: 'recording', deleteRequested: false, bucket: BUCKET, prefix: recordingPrefix(round, session) } as never);
  }
  await fake.store.recordBot({ recallBotId: BOT, bookingId: BOOKING, watchStream: true, watchVideo: true });

  const app = express();
  // The stand-in object store (R2): presigned URLs point here.
  app.put('/store/:key', express.raw({ type: () => true, limit: '64mb' }), (req: Request, res: Response) => {
    const key = decodeURIComponent(String(req.params.key));
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const etag = `"${createHash('md5').update(body).digest('hex')}"`;
    if (typeof req.query.upload === 'string') {
      const upload = uploads.get(req.query.upload);
      if (!upload || upload.key !== key) return void res.status(404).end();
      upload.parts.set(Number(req.query.part), { bytes: body, etag });
      return void res.status(200).set('ETag', etag).end();
    }
    // A presigned PUT signs its Content-Type: anything else is refused, as S3 / R2 do.
    if (signedPut.get(key) !== req.header('content-type')) return void res.status(403).end();
    objects.set(key, { bytes: body, contentType: req.header('content-type') ?? null });
    res.status(200).set('ETag', etag).end();
  });
  app.get('/store/:key', (req: Request, res: Response) => {
    const storeKey = decodeURIComponent(String(req.params.key));
    storeGets.set(storeKey, (storeGets.get(storeKey) ?? 0) + 1);
    const object = objects.get(storeKey);
    if (!object) return void res.status(404).end();
    res.status(200).set('Content-Type', object.contentType ?? 'application/octet-stream').send(object.bytes);
  });

  const recorder = (req: Request, res: Response, next: NextFunction): void => {
    const json = res.json.bind(res);
    let answer: unknown = null;
    res.json = (value: unknown) => { answer = value; return json(value); };
    res.on('finish', () => {
      calls.push({
        method: req.method,
        route: routeOf(req.originalUrl),
        status: res.statusCode,
        body: (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
        answer,
        leaseEpoch: fake.bindings.get(BOOKING)?.epoch ?? null,
      });
    });
    next();
  };
  const workerAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (req.header('authorization') !== `Bearer ${WORKER_SECRET}`) return void res.status(403).json({ error: 'access_denied' });
    next();
  };
  // The recorder goes BEFORE the body parser: a request the parser refuses (413, 400) never reaches what
  // follows it, and must still be in the table. The recorder reads req.body when the answer finishes,
  // so it still sees the parsed body of every accepted request.
  app.use(API_BASE, recorder, express.json({ limit: '64kb' }), createR1IntegrityInternalRouter({
    store: fake.store,
    push: async (sessionId, attributes) => { pushes.push({ sessionId, attributes }); return 'ok'; },
    participantEvents: async () => [
      { type: 'join', participantId: BOT_PID, isBot: true, occurredAt: new Date(now - 60_000).toISOString() },
      { type: 'join', participantId: CANDIDATE_PID, isBot: null, occurredAt: new Date(now - 30_000).toISOString() },
    ] as never,
    env: {
      R1_MEET_INTEGRITY: 'staff',
      R1_MEET_INTEGRITY_POSTCALL: 'on',
      R1_INTEGRITY_SERVICE_SECRET: SERVICE_SECRET,
    },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    workerAuth,
    recordingConfig: () => ({ enabled: true, status: 'enabled', s3: { bucket: BUCKET } }) as unknown as R1RecordingConfig,
    objectStore,
    recheck: async () => undefined,
    jobs: jobsFake.store,
    pin: async () => undefined,
  }));
  await new Promise<void>((resolve) => {
    apiServer = app.listen(0, '127.0.0.1', () => resolve());
  });
  apiPort = (apiServer!.address() as AddressInfo).port;
}

// ── the watcher half ────────────────────────────────────────────────────────

async function startWatcher(): Promise<void> {
  watchPort = await freePort();
  const env: Record<string, string> = {
    ...baseEnv(),
    RECALL_WEBHOOK_SECRET: RECALL_SECRET,
    R1_INTEGRITY_SERVICE_SECRET: SERVICE_SECRET,
    R1_WATCH_INBOUND_SECRET: INBOUND_SECRET,
    R1_WATCH_API_URL: `http://127.0.0.1:${apiPort}`,
    R1_WATCH_ALLOWED_HOSTS: '127.0.0.1',
    R1_WATCH_PORT: String(watchPort),
    R1_WATCH_MODEL_DIR: MODELS,
    R1_WATCH_IDENTITY: 'off',
    R1_WATCH_BUILD: 'rehearsal',
    R1_WATCH_CAPTURE_DIR: path.join(tmp, 'capture'),
    R1_WATCH_JOB_DIR: path.join(tmp, 'jobs'),
    R1_WATCH_EVAL_DIR: path.join(tmp, 'eval'),
    // this laptop's disk is nearly full: the free-disk floor is lowered for the rehearsal only
    R1_WATCH_CAPTURE_MIN_FREE_MB: '64',
  };
  watcher = spawnPython(['-m', 'r1_watch'], env);
  watcher.stdout!.on('data', (chunk: Buffer) => { watcherOut.push(chunk.toString('utf8')); });
  watcher.stderr!.on('data', (chunk: Buffer) => { watcherErr.push(chunk.toString('utf8')); });
  watcher.on('exit', (code) => { watcherExit = code ?? -1; });
  await until('the watcher answers /healthz', async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${watchPort}/healthz`);
      return res.status === 200 && (await res.text()) === 'ok';
    } catch {
      return false;
    }
  }, 60_000);
}

function stopChildren(): void {
  for (const child of children) {
    try { child.kill(); } catch { /* already gone */ }
  }
}

function removeTmp(): void {
  if (tmp === '') return;
  for (let i = 0; i < 5; i += 1) {
    try {
      rmSync(tmp, { recursive: true, force: true });
      return;
    } catch {
      const until = Date.now() + 500;
      while (Date.now() < until) { /* Windows releases file handles a moment after a process exits */ }
    }
  }
}

function sizeOf(dir: string): number {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    total += st.isDirectory() ? sizeOf(full) : st.size;
  }
  return total;
}

describe.skipIf(!ENABLED)('M044 B5 rehearsal self-check: a request the body parser refuses is recorded (no watcher)', () => {
  it('an oversized body (413) and a malformed one (400) appear in the table and fail "every request accepted"', async () => {
    await startApi();
    try {
      const url = `http://127.0.0.1:${apiPort}${API_BASE}/flags`;
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${SERVICE_SECRET}` };
      const big = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }) });
      expect(big.status).toBe(413);
      const broken = await fetch(url, { method: 'POST', headers, body: '{"booking_id":' });
      expect(broken.status).toBe(400);
      expect(calls.map((c) => [c.method, c.route, c.status])).toEqual([['POST', '/flags', 413], ['POST', '/flags', 400]]);
      expect(calls.filter(unexpected)).toHaveLength(2);
      expect(table()).toContain('413 x1');
    } finally {
      await new Promise((r) => apiServer!.close(() => r(undefined)));
      apiServer = null;
      calls.length = 0;
    }
  });
});

describe.skipIf(!ENABLED)('M044 B5 rehearsal: the real watcher process against the real internal router', () => {
  beforeAll(async () => {
    process.once('exit', stopChildren);
    tmp = mkdtempSync(path.join(tmpdir(), 'r1-rehearsal-'));
    await startApi();
    await startWatcher();
  }, 90_000);

  afterAll(async () => {
    // eslint-disable-next-line no-console
    console.log(`\nrehearsal status codes (route, status x count):\n${table()}\n`
      + `compose: ${JSON.stringify(composeFacts)}; post-call: ${JSON.stringify(postcallAnswers.map((a) => ({ inputs: a.label, source: a.status.result?.source, videoS: a.status.result?.coverage.videoS })))}\n`);
    stopChildren();
    await new Promise((r) => setTimeout(r, 500));
    if (apiServer !== null) await new Promise((r) => apiServer!.close(() => r(undefined)));
    removeTmp();
  });

  it('pre-wake: the API\'s real client wakes the watcher and reads it ready (contracts 4.2)', async () => {
    const client = createR1WatchClient(
      { httpsBase: `https://127.0.0.1:${watchPort}`, secret: INBOUND_SECRET, machineIds: [] },
      { fetch: loopbackFetch },
    );
    expect(await client.wake(null)).toBe('waking');
    await until('the watcher is ready', async () => (await client.ready(null)) === 'ready', 60_000);
    // A wrong bearer is refused by both routes.
    const wrong = createR1WatchClient({ httpsBase: `https://127.0.0.1:${watchPort}`, secret: secret(), machineIds: [] }, { fetch: loopbackFetch });
    expect(await wrong.wake(null)).toBe('refused');
    expect(await wrong.ready(null)).toBe('refused');
    // The ready answer has exactly the four engine keys of ruling R6.
    const res = await fetch(`http://127.0.0.1:${watchPort}/v1/ready`, { headers: { authorization: `Bearer ${INBOUND_SECRET}` } });
    const body = await res.json() as { engines: Record<string, boolean>; version: string };
    expect(body.engines).toEqual({ pb_face: true, pb_vad: true, pb_identity_face: false, pb_identity_voice: false });
    expect(body.version).toBe('rehearsal');
  }, 90_000);

  it('call 1: a normal call (face out of view, a second face, a spoken line, the re-bind, a normal end)', async () => {
    const driver = runTool(['call', '--url', wsUrl(), '--secret-env', 'R1_REHEARSAL_RECALL_SECRET', '--bot-id', BOT,
      '--scenario', 'full', '--hold-s', '3'], { R1_REHEARSAL_RECALL_SECRET: RECALL_SECRET }, 120_000);
    // The face_absent episode reaches the API; the voice worker then reports Lexy spoke its line, and
    // the watcher learns it from its 30 s re-bind (ruling R8) and sends the after-check (3.5).
    const absent = await until('face_absent stored', () => flagsOf('face_absent', 1)[0], 60_000);
    const spokenAt = new Date(Date.parse(absent.startedAt) + 1000).toISOString();
    const reported = await fetch(`http://127.0.0.1:${apiPort}${API_BASE}/intervention`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WORKER_SECRET}` },
      body: JSON.stringify({
        session_id: SESSION, rule_id: 'face_absent', flag8: absent.flag8, outcome: 'spoken', line_turn_index: 41,
        reply_turn_indexes: [42], asked_at: absent.startedAt, spoken_at: spokenAt, neutral_answer_used: false,
      }),
    });
    expect(reported.status).toBe(200);
    const result = await driver;
    expect(result.close_code).toBe(1000);
    callSpans.push({ t0: Number(result.t0_ms), seconds: Number(result.media_s) });
    await until('call 1 health ended', () => fake.health.get(`${BOOKING}:1`)?.status === 'ended', 30_000);
    await until('the after-check stored', () => fake.interventions.find((i) => i.flag8 === absent.flag8 && i.after_check != null), 30_000);
    await until('every call-1 flag ended', () => fake.flags.filter((f) => f.epoch === 1).every((f) => f.endedAt !== null), 30_000);

    const ended = flagsOf('face_absent', 1)[0]!;
    expect((ended.measured as Record<string, unknown>).ended_by).toBe('face_back');
    const multiple = flagsOf('faces_multiple', 1);
    expect(multiple.length).toBe(1);
    expect((multiple[0]!.measured as Record<string, unknown>).ended_by).toBe('single_face');
    // Mode `on` (a staff trial under `staff`): the API asked Lexy for face_absent and faces_multiple.
    expect(pushes.some((p) => p.sessionId === SESSION && Object.keys(p.attributes).includes('r1_meet_int_face_absent'))).toBe(true);
    // The map: the candidate decided by the sticky rule.
    expect(fake.candidates.some((c) => c.row.participantId === CANDIDATE_PID && c.row.role === 'candidate' && c.epoch === 1)).toBe(true);
    // Stills: uploaded to the presigned URL, verified (JPEG, size) and counted by still-done.
    await until('stills counted', () => ended.evidenceMask !== 0 || flagsOf('face_absent', 1)[0]!.evidenceMask !== 0, 30_000);
    const stillKeys = [...objects.keys()].filter((k) => k.startsWith(`${recordingPrefix(ROUND, SESSION)}integrity/`));
    expect(stillKeys.length).toBeGreaterThan(0);
    for (const key of stillKeys) expect(objects.get(key)!.bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    const health = fake.health.get(`${BOOKING}:1`)!;
    expect(health.connects).toBe(1);
    expect(Number(health.frames_decoded)).toBeGreaterThan(0);
    expect(health.cam_src_height_max).toBe(360);
    // the 30 s re-bind (with the epoch) happened
    expect(calls.some((c) => c.route === '/bind' && c.body.epoch === 1 && c.status === 200)).toBe(true);
  }, 180_000);

  it('call 2: the socket drops and Recall reconnects (the epoch rises; the old socket is fenced)', async () => {
    const result = await runTool(['call', '--url', wsUrl(), '--secret-env', 'R1_REHEARSAL_RECALL_SECRET', '--bot-id', BOT,
      '--scenario', 'drop'], { R1_REHEARSAL_RECALL_SECRET: RECALL_SECRET }, 120_000);
    expect(result.aborted).toBe(true);
    expect(result.close_code).toBe(1000);
    callSpans.push({ t0: Number(result.t0_ms), seconds: Number(result.media_s) });
    await until('epoch 3 health ended', () => fake.health.get(`${BOOKING}:3`)?.status === 'ended', 30_000);
    await until('epoch 2 health written', () => fake.health.get(`${BOOKING}:2`), 30_000);
    expect(fake.bindings.get(BOOKING)?.epoch).toBe(3);
    expect(fake.health.get(`${BOOKING}:2`)!.status).toBe('lost');
    await until('the second socket\'s flags ended', () => flagsOf('face_absent', 3).length > 0 && flagsOf('face_absent', 3).every((f) => f.endedAt !== null), 30_000);
    // The episode open when the first socket was lost: ended by that socket (socket_lost), or left for
    // the API's own supersede (R27) when the end arrived after the new bind (409 stale_epoch).
    const lost = flagsOf('face_absent', 2);
    expect(lost.length).toBe(1);
    if (lost[0]!.endedAt !== null) expect(['socket_lost', 'superseded']).toContain((lost[0]!.measured as Record<string, unknown>).ended_by);
  }, 150_000);

  it('capture status, then the post-call (capture, Recall parts), compose, and post-call on the composite, both ways', async () => {
    const client = jobsClient();
    expect(client.configured()).toBe(true);
    // R23: the machine holds the call's capture.
    const capture = await client.captureStatus(BOOKING, null);
    expect(capture).toMatchObject({ ok: true, value: { held: true, live: false, machine: null } });

    // In the stand-in store: the worker's OGG and one 360p webcam part as Recall's (the "Recall" link
    // is a loopback link to the stand-in). They are call 1's: they start when its media clock did.
    const mediaDir = path.join(tmp, 'media');
    const made = await runTool(['media', '--out', mediaDir]);
    const prefix = recordingPrefix(ROUND, SESSION);
    const files = (made.files as Record<string, { name: string }>);
    for (const kind of ['audio', 'part']) {
      objects.set(`${prefix}rehearsal/${files[kind]!.name}`, {
        bytes: readFileSync(path.join(mediaDir, files[kind]!.name)),
        contentType: kind === 'audio' ? 'audio/ogg' : 'video/mp4',
      });
    }
    const store = objectStore();
    const key = (kind: string) => `${prefix}rehearsal/${files[kind]!.name}`;
    const rules = r1IntegrityRulesForWatcher(resolveR1IntegrityRules(null).rules);
    const call1 = callSpans[0]!;
    const webcamParts = () => Promise.all(callSpans.map(async (span) => ({
      participant_id: CANDIDATE_PID, type: 'webcam' as const, start_abs_ms: span.t0, duration_ms: Math.round(span.seconds * 1000),
      url: await store.presignGet(key('part'), R1_WATCH_LINK_TTL_SEC, { contentType: 'video/mp4' }),
    })));

    // 4.4, the three shapes the recording lane sends (recording-lane.ts startPostcall).
    const runPostcall = async (
      label: string,
      attempt: { session: string; round: string },
      request: { video_url: string | null; candidate_only_inputs: R1PostcallRequestInputs },
    ): Promise<R1PostcallStatus> => {
      const jobId = randomUUID();
      expect(await jobsFake.store.register({ id: jobId, kind: 'post_call', bookingId: BOOKING, sessionId: attempt.session, roundId: attempt.round,
        attempt: 1, machineId: null, withVideo: true, startedAt: new Date().toISOString() })).toBe('ok');
      const started = await client.startPostcall({
        job_id: jobId,
        booking_id: BOOKING,
        session_id: attempt.session,
        round_id: attempt.round,
        recording_started_at: new Date(call1.t0).toISOString(),
        video_url: request.video_url,
        audio_url: await store.presignGet(key('audio'), R1_WATCH_LINK_TTL_SEC, { contentType: 'audio/ogg' }),
        audio_started_at_ms: call1.t0,
        rules,
        candidate_only_inputs: request.candidate_only_inputs,
      }, null);
      expect(started).toEqual({ ok: true, value: null });
      const status = await poll(`post-call (${label})`, () => client.postcallStatus(jobId, null), 120_000);
      await jobsFake.store.finish(jobId, { status: status.status === 'done' ? 'done' : 'failed', error: status.error } as never, new Date().toISOString());
      postcallAnswers.push({ label, status });
      return status;
    };
    // (a) no candidate-only stored file yet: this machine's capture, with Recall's parts beside it.
    const fromCapture = await runPostcall('capture', { session: SESSION, round: ROUND }, { video_url: null, candidate_only_inputs: { capture: true, parts: await webcamParts() } });
    expect(fromCapture).toMatchObject({ status: 'done', error: null, result: { source: 'candidate_inputs' } });
    expect(fromCapture.result!.coverage.videoS).toBeGreaterThanOrEqual(30);
    // (b) no capture on this machine: Recall's separate webcam parts only.
    const fromParts = await runPostcall('parts', { session: SESSION_B, round: ROUND_B }, { video_url: null, candidate_only_inputs: { capture: false, parts: await webcamParts() } });
    expect(fromParts).toMatchObject({ status: 'done', error: null, result: { source: 'candidate_inputs' } });
    // The capture job confirmed call 1's live episodes (R15 reconcile: linked to its detections); the
    // parts job's attempt has no live flags, so its episodes are post-call flags with their stills.
    for (const rule of ['face_absent', 'faces_multiple']) {
      expect(jobsFake.post(flagsOf(rule, 1)[0]!).postCallStatus, rule).toBe('confirmed');
      const own = fake.flags.filter((f) => f.sessionId === SESSION_B && f.origin === 'post_call' && f.ruleId === rule);
      // one episode per webcam part (both parts show call 1's scenes)
      expect(own.length, rule).toBeGreaterThanOrEqual(1);
      for (const flag of own) expect(flag.evidenceMask, rule).not.toBe(0);
    }

    // R36: a later try on the same attempt (the lane starts one after a failed try, whose flags stay):
    // every episode already has its post-call flag, so each detection is answered `stills: false`, the
    // watcher asks no still for it, and nothing new is stored.
    const storedB = fake.flags.filter((f) => f.sessionId === SESSION_B).map((f) => `${f.id}:${f.evidenceMask}`).sort();
    const beforeRetry = calls.length;
    const retry = await runPostcall('parts, a later try', { session: SESSION_B, round: ROUND_B }, { video_url: null, candidate_only_inputs: { capture: false, parts: await webcamParts() } });
    expect(retry).toMatchObject({ status: 'done', error: null, result: { source: 'candidate_inputs' } });
    const retryFlags = calls.slice(beforeRetry).filter((c) => c.route === '/flags');
    expect(retryFlags.length).toBeGreaterThanOrEqual(2);
    for (const c of retryFlags) expect(c.answer, 'a later try\'s detection').toMatchObject({ stills: false });
    expect(calls.slice(beforeRetry).filter((c) => c.route.startsWith('/flags/still'))).toEqual([]);
    expect(fake.flags.filter((f) => f.sessionId === SESSION_B).map((f) => `${f.id}:${f.evidenceMask}`).sort()).toEqual(storedB);

    // 4.5: compose, uploaded in parts to presigned PUTs (recording-lane.ts startCompose). Which source the
    // watcher must use follows from its own R23 answer: this machine's capture (`composite_source`) when it
    // covers at least 98% of the candidate's camera-on time (the union of the webcam parts), else Recall's
    // 360p parts (`composite_360`). Nothing is captured before the candidate is established (task B4), so
    // in these short synthetic calls the capture usually misses more than 2% and the parts are used; in a
    // 20-minute call the same seconds are well under 2%.
    const held = await client.captureStatus(BOOKING, null);
    expect(held).toMatchObject({ ok: true, value: { held: true } });
    const cameraOnS = callSpans.reduce((sum, span) => sum + span.seconds, 0);
    const webcamS = held.ok ? held.value.webcamS : 0; // whole seconds, rounded down
    const expectedContent = webcamS / cameraOnS >= 0.98 ? 'composite_source'
      : (webcamS + 1) / cameraOnS < 0.98 ? 'composite_360' : null; // null: within a second of the line
    const partGetsBefore = storeGets.get(key('part')) ?? 0;
    const compositeKey = `${prefix}composite.mp4`;
    const uploadId = await store.createMultipart(compositeKey, 'video/mp4');
    const partUrls: string[] = [];
    for (let n = 1; n <= R1_COMPOSE_PART_URLS; n += 1) partUrls.push(await store.presignPart(compositeKey, uploadId, n, R1_WATCH_LINK_TTL_SEC));
    const composeId = randomUUID();
    expect(await client.startCompose({
      job_id: composeId,
      booking_id: BOOKING,
      session_id: SESSION,
      audio_url: await store.presignGet(key('audio'), R1_WATCH_LINK_TTL_SEC, { contentType: 'audio/ogg' }),
      audio_started_at_ms: call1.t0,
      upload: { upload_id: uploadId, part_urls: partUrls, part_bytes: R1_COMPOSE_PART_BYTES },
      // The candidate's camera-on time, as Recall's webcam parts give it (the union of the parts).
      fallback_parts: await webcamParts(),
      av_offset_ms: 0,
    }, null)).toEqual({ ok: true, value: null });
    const composed: R1ComposeStatus = await poll('compose', () => client.composeStatus(composeId, null), 150_000);
    composeAnswer = composed;
    expect(composed).toMatchObject({ status: 'done', error: null });
    const content = composed.result!.content;
    expect(['composite_source', 'composite_360']).toContain(content);
    if (expectedContent !== null) expect(content, `capture ${webcamS} s of ${cameraOnS} s camera-on`).toBe(expectedContent);
    // The 360p path downloads Recall's parts (one link per part, the same object here); the capture path never does.
    const partGets = (storeGets.get(key('part')) ?? 0) - partGetsBefore;
    if (content === 'composite_360') expect(partGets).toBeGreaterThanOrEqual(1);
    else expect(partGets).toBe(0);
    composeFacts = { content, webcamS, cameraOnS };
    const result = composed.result!;
    // The parts the watcher reports are exactly what the store received, and they add up to its sha256.
    const parts = uploads.get(uploadId)!.parts;
    expect(result.parts.map((p) => p.n)).toEqual([...parts.keys()].sort((a, b) => a - b));
    for (const part of result.parts) expect(parts.get(part.n)!.etag).toBe(part.etag);
    const whole = Buffer.concat(result.parts.map((p) => parts.get(p.n)!.bytes));
    expect(whole.length).toBe(result.bytes);
    expect(createHash('sha256').update(whole).digest('hex')).toBe(result.sha256);
    // A composite made from the capture deletes it once uploaded (README); one made from Recall's parts
    // leaves it to the API's delete (4.6), which is idempotent and leaves nothing held either way.
    expect(await client.captureStatus(BOOKING, null)).toMatchObject({ ok: true, value: { held: content === 'composite_360' } });
    expect(await client.deleteCapture(BOOKING, null)).toEqual({ ok: true, value: null });
    expect(await client.captureStatus(BOOKING, null)).toMatchObject({ ok: true, value: { held: false } });
    expect(await client.deleteCapture(BOOKING, null)).toEqual({ ok: true, value: null });

    // (c) the composite is now the stored candidate-only file (R19): the post-call reads it.
    objects.set(compositeKey, { bytes: whole, contentType: 'video/mp4' });
    const fromFile = await runPostcall('composite file', { session: SESSION_C, round: ROUND_C }, {
      video_url: await store.presignGet(compositeKey, R1_WATCH_LINK_TTL_SEC, { contentType: 'video/mp4' }), candidate_only_inputs: null,
    });
    expect(fromFile).toMatchObject({ status: 'done', error: null, result: { source: 'file' } });
    expect(fromFile.result!.coverage.videoS).toBeGreaterThanOrEqual(30);
    expect(fake.flags.some((f) => f.sessionId === SESSION_C && f.origin === 'post_call' && f.ruleId === 'face_absent')).toBe(true);
  }, 300_000);

  it('every request the watcher made was accepted, and no log line carries an id, a secret or a URL', () => {
    const watcherCalls = calls.filter((c) => c.route !== '/intervention');
    // eslint-disable-next-line no-console
    console.log(`post-call answers: ${JSON.stringify(postcallAnswers.map((a) => ({ inputs: a.label, ...a.status.result, error: a.status.error })))}\n`
      + `compose answer: ${JSON.stringify(composeAnswer && { ...composeAnswer.result, parts: composeAnswer.result?.parts.length, sha256: undefined })}`);
    const bad = watcherCalls.filter(unexpected).map((c) => ({ route: c.route, status: c.status, answer: c.answer, epoch: c.body.epoch, job: c.body.job_id, lease: c.leaseEpoch }));
    expect(bad).toEqual([]);
    // R36: no still request is ever answered 404, and none is made for a detection answered stills false.
    const stillCalls = watcherCalls.filter((c) => c.route === '/flags/still-url' || c.route === '/flags/still-done');
    expect(stillCalls.filter((c) => c.status === 404)).toEqual([]);
    const noStills = new Set(watcherCalls
      .filter((c) => c.route === '/flags' && (c.answer as { stills?: unknown } | null)?.stills === false)
      .map((c) => c.body.detection_id));
    expect(noStills.size, 'the run covers at least one detection answered stills false').toBeGreaterThan(0);
    expect(stillCalls.filter((c) => noStills.has(c.body.detection_id)).map((c) => c.route)).toEqual([]);
    for (const route of ['/bind', '/candidate-map', '/flags', '/flags/end', '/flags/after-check', '/flags/still-url', '/flags/still-done', '/health', '/live']) {
      expect(watcherCalls.some((c) => c.route === route && c.status === 200), route).toBe(true);
    }
    const logs = watcherOut.join('') + watcherErr.join('');
    for (const needle of [BOOKING, BOT, SESSION, ROUND, SESSION_B, SESSION_C, SERVICE_SECRET, INBOUND_SECRET, RECALL_SECRET.slice(6, 30), `127.0.0.1:${apiPort}/store`]) {
      expect(logs.includes(needle), 'a log line carries an id, a secret or a URL').toBe(false);
    }
    // The temporary files stay small (synthetic media only).
    expect(sizeOf(tmp)).toBeLessThan(12 * 1024 * 1024);
  });
});
