/**
 * `POST /api/r1/meet/tile-report`: the Meet bridge page's tile health report (owner 2026-12-04:
 * "Have the tile report its health to our logs (quality level, any fallback to the old tile)").
 *
 * The router under test is the real one over the shared in-memory harness; the 0158 function
 * `record_r1_meet_tile_report` is doubled here with the migration's rules (last values, maxima,
 * the first fallback, at most 40 reports). It proves:
 *   1 the switch: off answers 503 meet_disabled before anything is read;
 *   2 the strict body: unknown keys, missing keys, out-of-range values, unknown words and an
 *     oversized body are refused before any read;
 *   3 the ticket: unknown, never exchanged (unclaimed) and more than 15 minutes past its window are
 *     each answered exactly like an unknown ticket on the exchange;
 *   4 the happy path: 204 with no body, one closed log line (info, or warn on a fallback or quality
 *     3+), the report stored by booking id, and no ticket, digest or id in any log line;
 *   5 a storage failure is still 204 with one closed warn; past the cap nothing is logged;
 *   6 through createApp: public by exact path, its own per-ticket bucket;
 *   7 the governor section (2026-12-07) and the rollout orders: an old page's body (no `governor`)
 *     on this API, a new page's body on this API, and a new page's body on an API from before 0160
 *     (its strict schema, which is this one without `governor`): refused 400, and the same report
 *     without the section accepted (the page's sender re-sends it so, r1-meet-tile-report.ts);
 *   8 the audio section (0161) and the rollout orders: an old page's body on this API, a new page's
 *     body on this API, on the API live before 0161 (strict, `governor` but no `audio`) and on one
 *     from before 0160; the closed word's audio suffix; the largest body still fits 2 KB.
 *
 * The write is 0161's `record_r1_meet_tile_report_v3(p_booking_id, p_now, p_report)`: the parsed
 * report as one JSON object. It records through 0160's v2 (0158's rules plus the governor section)
 * and then stores the audio section; a report without a section leaves the stored one. The double
 * below follows those rules.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const mocks = vi.hoisted(() => ({ db: { current: null as any } }));

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => mocks.db.current.from(table),
    rpc: (fn: string, args: unknown) => mocks.db.current.rpc(fn, args),
    storage: { from: () => ({}) },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

process.env.RATE_LIMIT_IP = '100000';
process.env.RATE_LIMIT_DEFAULT = '100000';

import { createApp } from '../app.js';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { R1_MEET_EXCHANGE_LIMIT, R1_MEET_TILE_REPORT_LIMIT } from '../lib/r1/rate-limit.js';
import {
  R1_MEET_TILE_FALLBACKS,
  R1_MEET_TILE_REPORT_GRACE_MS,
  R1_MEET_TILE_REPORT_RPC,
  R1_MEET_TILE_REPORTS_PER_BOOKING,
  R1_MEET_TILE_GOVERNOR_COUNT_MAX,
  R1_MEET_TILE_AUDIO_BOUNDS,
  r1MeetTileAudioBucket,
  r1MeetTileReportSchema,
  r1MeetTileReportWord,
} from '../lib/r1/meet/tile-report.js';
import type { R1CandidateDeps } from '../routes/r1-candidate.js';
import {
  MEET_BOOKING,
  MEET_TICKET,
  NOW,
  WORKER_SECRET,
  addMeetBooking,
  buildHarness,
  meetTicketDigest,
  seedMeetRound,
  seedTables,
  type Harness,
} from './support/r1-candidate-harness.js';
import type { Row, Tables } from './support/r1-candidate-fake-db.js';

const ROUTE = '/api/r1/meet/tile-report';
const EXCHANGE = '/api/r1/meet/exchange';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const HEX64 = /[a-f0-9]{64}/;
const ENV_KEYS = ['R1_ENABLED', 'WORKER_CONTEXT_SECRET', 'R1_MEET_ENABLED'];
const savedEnv: Record<string, string | undefined> = {};

/** A full, valid report: what the glow tile sends while healthy. */
const REPORT = Object.freeze({
  tile: 'glow',
  fallback: null,
  quality: 0,
  frame_ms: 8,
  interval_ms: 77,
  raf_ms: 16,
  fx_ms: 7,
  orb_ms: 1,
  levels: 'meter',
  meeting_levels: 'meter',
  viewport_w: 1280,
  viewport_h: 720,
  dpr_x100: 100,
  cores: 4,
  stage: 'live',
  uptime_s: 42,
  seq: 1,
});

let h: Harness;
let clock: number;
let warnings: ReturnType<typeof vi.spyOn>;
let errors: ReturnType<typeof vi.spyOn>;
let stdout: ReturnType<typeof vi.spyOn>;
/** What the record double stored, by booking id, as 0158 does. */
let stored: Map<string, Row>;
let storeFails: boolean;

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.R1_ENABLED = 'true';
  process.env.WORKER_CONTEXT_SECRET = WORKER_SECRET;
  delete process.env.R1_MEET_ENABLED;
  clock = NOW;
  stored = new Map();
  storeFails = false;
  warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  use(claimedTables());
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** The 0161 function, doubled with its rules (0158's and 0160's through v2, then the audio section). */
function recordDouble(args: Record<string, any>): boolean {
  const booking = h.tables.r1_meet_bookings?.find((row) => row.id === args.p_booking_id);
  if (!booking) return false;
  const report = args.p_report as Record<string, any>;
  const governor = report.governor ?? null;
  const audio = report.audio ?? null;
  const row = stored.get(args.p_booking_id);
  if (!row) {
    stored.set(args.p_booking_id, {
      reports: 1,
      tile: report.tile,
      fallback: report.fallback,
      quality_last: report.quality,
      quality_max: report.quality,
      frame_ms_max: report.frame_ms,
      stage_last: report.stage,
      gov_drops: governor?.drops ?? null,
      gov_last_drop: governor?.last_drop ?? null,
      gov_ceiling: governor?.ceiling ?? null,
      audio_samples: audio?.samples ?? null,
      audio_loss_x100: audio?.loss_x100 ?? null,
      audio_worst_x100: audio?.worst_x100 ?? null,
    });
    return true;
  }
  if (row.reports >= R1_MEET_TILE_REPORTS_PER_BOOKING) return false;
  row.reports += 1;
  row.tile = report.tile;
  row.fallback = row.fallback ?? report.fallback;
  row.quality_last = report.quality;
  row.quality_max = Math.max(row.quality_max ?? -1, report.quality ?? -1);
  row.frame_ms_max = Math.max(row.frame_ms_max ?? -1, report.frame_ms ?? -1);
  row.stage_last = report.stage;
  if (governor) {
    row.gov_drops = governor.drops;
    row.gov_last_drop = governor.last_drop;
    row.gov_ceiling = governor.ceiling;
  }
  if (audio) {
    row.audio_samples = audio.samples;
    row.audio_loss_x100 = audio.loss_x100;
    row.audio_worst_x100 = audio.worst_x100;
  }
  return true;
}

/** A governor section as the glow tile sends it after two drops (the last one on cost) and one climb. */
const GOVERNOR = Object.freeze({
  drops: 3,
  climbs: 1,
  last_drop: 'cost',
  ceiling: 2,
  first_drop_s: 64,
  first_drop_live_s: 23,
  l0_s: 64,
  l1_s: 40,
  l2_s: 300,
  l3_s: 0,
  l4_s: 0,
  l0_ms: 27,
  l1_ms: 26,
  l2_ms: 11,
  l3_ms: null,
});

/** An audio section as a live page sends it: about 1 % lost, under 1 % concealed, crackle early. */
const AUDIO = Object.freeze({
  samples: 38,
  packets_received: 3_700,
  packets_lost: 37,
  loss_x100: 99,
  jitter_ms: 4,
  jitter_ms_max: 19,
  conceal_x100: 87,
  conceal_events: 9,
  worst_x100: 412,
  worst_at_live_s: 2,
  jb_ms: 61,
  playout_synth_x100: null,
  playout_synth_events: null,
  long_tasks: 3,
  long_task_ms: 240,
});

function use(tables: Tables, overrides: Partial<R1CandidateDeps> = {}): Harness {
  h = buildHarness(tables, { meetEnabled: () => true, now: () => clock, ...overrides });
  const original = h.db.rpc;
  h.db.rpc = async (fn: string, args: any) => {
    if (fn !== R1_MEET_TILE_REPORT_RPC) return original(fn, args);
    h.db.rpcCalls.push({ fn, args });
    if (storeFails) return { data: null, error: { message: 'boom' } };
    return { data: recordDouble(args), error: null };
  };
  mocks.db.current = h.db;
  return h;
}

/** A Meet round with one booking whose ticket the bridge has already exchanged. */
function claimedTables(over: Partial<Row> = {}): Tables {
  const tables = seedMeetRound(seedTables());
  addMeetBooking(tables, { status: 'in_call', ticket_claimed_at: new Date(NOW - 60_000).toISOString(), ...over });
  return tables;
}

function booking(): Row {
  return h.tables.r1_meet_bookings![0]!;
}

const send = (body: unknown) => request(h.app).post(ROUTE).send(body as object);
const report = (over: Record<string, unknown> = {}) => send({ ticket: MEET_TICKET, ...REPORT, ...over });

/** Every line the logger wrote, at any level, as text. */
function allLogText(): string {
  const parts = [
    ...warnings.mock.calls.map((args: unknown[]) => String(args[0])),
    ...errors.mock.calls.map((args: unknown[]) => String(args[0])),
    ...stdout.mock.calls.map((args: unknown[]) => String(args[0])),
  ];
  return parts.join('\n');
}

function parsed(lines: Array<unknown[]>): Array<Record<string, unknown>> {
  return lines.flatMap((args) => {
    try {
      return [JSON.parse(String(args[0])) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

const infoLines = () => parsed(stdout.mock.calls as unknown[][]);
const warnLines = () => parsed(warnings.mock.calls as unknown[][]);
const tileLines = (lines: Array<Record<string, unknown>>) =>
  lines.filter((line) => String(line.error_category ?? '').startsWith('r1_meet_tile_report'));

function expectNoSecretsLogged(): void {
  const text = allLogText();
  expect(text).not.toContain(MEET_TICKET);
  expect(text).not.toContain(meetTicketDigest());
  expect(text).not.toMatch(HEX64);
  expect(text).not.toMatch(UUID);
}

// ─────────────────────────────────────────────────────────────────────────────

describe('1. the switch', () => {
  it('off: 503 meet_disabled before the body is read or anything is touched', async () => {
    use(claimedTables(), { meetEnabled: () => false });
    for (const body of [{ ticket: MEET_TICKET, ...REPORT }, { junk: true }, {}]) {
      const response = await send(body);
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'meet_disabled' });
    }
    expect(h.db.touched.size).toBe(0);
    expect(h.db.rpcCalls).toEqual([]);
  });
});

describe('2. the body is strict', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['an unknown key', { ticket: MEET_TICKET, ...REPORT, caption: 'hello' }],
    ['a missing key', (() => { const { cores: _c, ...rest } = { ticket: MEET_TICKET, ...REPORT }; return rest; })()],
    ['no ticket', { ...REPORT }],
    ['a malformed ticket', { ...REPORT, ticket: 'short' }],
    ['an unknown tile', { ticket: MEET_TICKET, ...REPORT, tile: 'fancy' }],
    ['an unknown fallback', { ticket: MEET_TICKET, ...REPORT, fallback: 'it broke' }],
    ['a quality above 4', { ticket: MEET_TICKET, ...REPORT, quality: 5 }],
    ['a negative quality', { ticket: MEET_TICKET, ...REPORT, quality: -1 }],
    ['a fractional frame cost', { ticket: MEET_TICKET, ...REPORT, frame_ms: 8.5 }],
    ['a frame cost above 10 s', { ticket: MEET_TICKET, ...REPORT, frame_ms: 10_001 }],
    ['an unknown level source', { ticket: MEET_TICKET, ...REPORT, levels: 'guess' }],
    ['too many cores', { ticket: MEET_TICKET, ...REPORT, cores: 257 }],
    ['an unknown stage', { ticket: MEET_TICKET, ...REPORT, stage: 'paused' }],
    ['a 31st report', { ticket: MEET_TICKET, ...REPORT, seq: 31 }],
    ['a report number 0', { ticket: MEET_TICKET, ...REPORT, seq: 0 }],
    ['a string number', { ticket: MEET_TICKET, ...REPORT, viewport_w: '1280' }],
    ['an uptime over a day', { ticket: MEET_TICKET, ...REPORT, uptime_s: 86_401 }],
  ];
  it.each(cases)('%s: 400 invalid_request, nothing read', async (_name, body) => {
    const response = await send(body);
    expect(response.status, response.text).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_request' });
    expect(h.db.touched.size).toBe(0);
    expect(h.db.rpcCalls).toEqual([]);
  });

  it('accepts null for every per-tile value (the classic tile has none)', () => {
    const classic = {
      ticket: MEET_TICKET, ...REPORT, tile: 'classic', fallback: 'frame_stall', quality: null, frame_ms: null,
      interval_ms: null, raf_ms: null, fx_ms: null, orb_ms: null, levels: null, meeting_levels: null,
    };
    expect(r1MeetTileReportSchema.safeParse(classic).success).toBe(true);
    for (const fallback of R1_MEET_TILE_FALLBACKS) {
      expect(r1MeetTileReportSchema.safeParse({ ...classic, fallback }).success, fallback).toBe(true);
    }
  });
});

describe('3. only a ticket the bridge exchanged, within 15 minutes of its window', () => {
  /** The exchange's own answer to an unknown ticket, as the reference. */
  async function exchangeUnknown(): Promise<request.Response> {
    return request(h.app).post(EXCHANGE).send({ ticket: 'mz' + 'q'.repeat(41) });
  }

  function expectLikeUnknown(response: request.Response, reference: request.Response): void {
    expect(response.status).toBe(reference.status);
    expect(response.text).toBe(reference.text);
    expect(response.body).toEqual({ error: 'ticket_unknown' });
    expect(response.headers['content-type']).toBe(reference.headers['content-type']);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['retry-after']).toBeUndefined();
    expect(h.db.rpcCalls.filter((call) => call.fn === R1_MEET_TILE_REPORT_RPC)).toEqual([]);
    expect(tileLines(infoLines())).toEqual([]);
    expect(tileLines(warnLines())).toEqual([]);
  }

  it('an unknown ticket', async () => {
    const reference = await exchangeUnknown();
    expect(reference.status).toBe(404);
    expectLikeUnknown(await send({ ticket: 'mz' + 'q'.repeat(41), ...REPORT }), reference);
  });

  it('a known ticket that was never exchanged (unclaimed)', async () => {
    use(claimedTables({ ticket_claimed_at: null, status: 'human_present' }));
    const reference = await exchangeUnknown();
    expectLikeUnknown(await report(), reference);
    // The report never claims it: the exchange can still use it.
    expect(booking().ticket_claimed_at).toBeNull();
  });

  it('more than 15 minutes past the ticket window', async () => {
    clock = Date.parse(booking().ticket_expires_at as string) + R1_MEET_TILE_REPORT_GRACE_MS + 1;
    const reference = await exchangeUnknown();
    expectLikeUnknown(await report(), reference);
  });

  it('within the 15 minutes after the window it is still accepted', async () => {
    clock = Date.parse(booking().ticket_expires_at as string) + R1_MEET_TILE_REPORT_GRACE_MS;
    const response = await report({ stage: 'ended' });
    expect(response.status).toBe(204);
    expect(stored.get(MEET_BOOKING)?.stage_last).toBe('ended');
  });

  it('a failed look-up is 503 service_unavailable and one closed warn', async () => {
    use(claimedTables());
    const original = h.db.from.bind(h.db);
    h.db.from = (table: string) => {
      if (table === 'r1_meet_bookings') throw new Error('down');
      return original(table);
    };
    const response = await report();
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'service_unavailable' });
    expect(tileLines(warnLines())).toEqual([
      expect.objectContaining({ error_category: 'r1_meet_tile_report_failed', error_type: 'peek_failed' }),
    ]);
    expectNoSecretsLogged();
  });
});

describe('4. a recorded report', () => {
  it('answers 204 with no body, stores it by booking and logs ONE closed info line', async () => {
    const response = await report();
    expect(response.status).toBe(204);
    expect(response.text).toBe('');
    expect(response.headers['cache-control']).toBe('no-store');
    const calls = h.db.rpcCalls.filter((call) => call.fn === R1_MEET_TILE_REPORT_RPC);
    expect(calls).toHaveLength(1);
    // The report exactly as parsed, without the ticket and with no section it did not carry.
    expect(calls[0]!.args).toEqual({
      p_booking_id: MEET_BOOKING,
      p_now: new Date(NOW).toISOString(),
      p_report: { ...REPORT },
    });
    expect(JSON.stringify(calls[0]!.args)).not.toContain(MEET_TICKET);
    // Nothing else is written: no claim, no bind, no admission.
    expect(h.db.rpcCalls.map((call) => call.fn)).toEqual([R1_MEET_TILE_REPORT_RPC]);
    const lines = tileLines(infoLines());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'info', error_category: 'r1_meet_tile_report', error_type: 'glow_q0_meter_meter' });
    expect(tileLines(warnLines())).toEqual([]);
    expectNoSecretsLogged();
  });

  it('warns on a fallback or quality 3 and above, with the closed word', async () => {
    await report({ quality: 3, seq: 2 });
    await report({ tile: 'classic', fallback: 'frame_stall', quality: null, levels: null, meeting_levels: null, seq: 3 });
    await report({ quality: 2, levels: 'reported', seq: 4 });
    expect(tileLines(warnLines()).map((line) => line.error_type)).toEqual(['glow_q3_meter_meter', 'classic_fallback_frame_stall']);
    expect(tileLines(infoLines()).map((line) => line.error_type)).toEqual(['glow_q2_reported_meter']);
    // The first fallback stays for the rest of the call; the maximum quality is kept.
    expect(stored.get(MEET_BOOKING)).toMatchObject({ reports: 3, fallback: 'frame_stall', quality_max: 3, quality_last: 2 });
    expectNoSecretsLogged();
  });

  it('every word it can log is a safe identifier of at most 64 characters', () => {
    for (const fallback of R1_MEET_TILE_FALLBACKS) {
      const word = r1MeetTileReportWord({ ...REPORT, tile: 'classic', fallback } as never);
      expect(word).toMatch(/^[a-z0-9_]{1,64}$/);
    }
    expect(r1MeetTileReportWord({ ...REPORT, tile: 'classic', quality: null, levels: null, meeting_levels: null } as never))
      .toBe('classic_qx_none_none');
  });
});

describe('5. best effort', () => {
  it('a storage failure is still 204, with one closed warn and nothing else', async () => {
    storeFails = true;
    const response = await report();
    expect(response.status).toBe(204);
    expect(response.text).toBe('');
    expect(tileLines(warnLines())).toEqual([
      expect.objectContaining({ error_category: 'r1_meet_tile_report_failed', error_type: 'store_failed' }),
    ]);
    expect(tileLines(infoLines())).toEqual([]);
    expectNoSecretsLogged();
  });

  it('past 40 reports a booking keeps what it has, the page still gets 204, and nothing is logged', async () => {
    for (let n = 0; n < R1_MEET_TILE_REPORTS_PER_BOOKING; n += 1) {
      expect((await report({ seq: (n % 30) + 1 })).status).toBe(204);
    }
    const logged = tileLines(infoLines()).length;
    expect(logged).toBe(R1_MEET_TILE_REPORTS_PER_BOOKING);
    const response = await report({ quality: 4 });
    expect(response.status).toBe(204);
    expect(stored.get(MEET_BOOKING)).toMatchObject({ reports: R1_MEET_TILE_REPORTS_PER_BOOKING, quality_max: 0 });
    expect(tileLines(infoLines())).toHaveLength(logged);
    expect(tileLines(warnLines())).toEqual([]);
  });
});

describe('6. through createApp', () => {
  function appWith(): ReturnType<typeof createApp> {
    return createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', auditSinkOverride: async () => undefined });
  }

  beforeEach(() => {
    setRateLimitStore(new MemoryRateLimitStore());
  });

  it('is public by exact path (dark: 503 meet_disabled), and near misses stay behind authentication', async () => {
    const app = appWith();
    const response = await request(app).post(ROUTE).send({ ticket: MEET_TICKET, ...REPORT });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'meet_disabled' });
    for (const [method, path] of [['get', ROUTE], ['post', `${ROUTE}/`], ['post', `${ROUTE}/extra`]] as const) {
      const miss = await (request(app) as any)[method](path).send({ ticket: MEET_TICKET });
      expect(miss.status, `${method} ${path}`).toBe(401);
    }
  });

  it('refuses a body over 2 KB before the route', async () => {
    process.env.R1_MEET_ENABLED = 'true';
    const app = appWith();
    const response = await request(app).post(ROUTE).send({ ticket: MEET_TICKET, ...REPORT, pad: 'x'.repeat(3000) });
    expect(response.status).toBe(413);
    expect(h.db.rpcCalls).toEqual([]);
  });

  it('has its own per-ticket bucket: the 13th report is refused, and the exchange bucket is untouched', async () => {
    const app = appWith();
    expect(R1_MEET_TILE_REPORT_LIMIT).toBe(12);
    for (let i = 0; i < R1_MEET_TILE_REPORT_LIMIT; i += 1) {
      expect((await request(app).post(ROUTE).send({ ticket: MEET_TICKET, ...REPORT })).status).toBe(503);
    }
    const limited = await request(app).post(ROUTE).send({ ticket: MEET_TICKET, ...REPORT });
    expect(limited.status).toBe(429);
    expect(limited.headers['x-ratelimit-limit']).toBe(String(R1_MEET_TILE_REPORT_LIMIT));
    const exchange = await request(app).post(EXCHANGE).send({ ticket: MEET_TICKET });
    expect(exchange.status).toBe(503);
    expect(exchange.headers['x-ratelimit-remaining']).toBe(String(R1_MEET_EXCHANGE_LIMIT - 1));
  });
});

describe('7. the governor section (2026-12-07) and the rollout orders', () => {
  it('names the 0161 write (which records through 0160)', () => {
    expect(R1_MEET_TILE_REPORT_RPC).toBe('record_r1_meet_tile_report_v3');
  });

  it('old page, new API: a body without `governor` is accepted, stored with no section, logged with the old word', async () => {
    const response = await report();
    expect(response.status).toBe(204);
    const call = h.db.rpcCalls.find((entry) => entry.fn === R1_MEET_TILE_REPORT_RPC)!;
    expect(call.args.p_report).not.toHaveProperty('governor');
    expect(call.args.p_report).not.toHaveProperty('audio');
    expect(tileLines(infoLines()).map((line) => line.error_type)).toEqual(['glow_q0_meter_meter']);
  });

  it('new page, new API: the section is stored and the closed word carries the drops and the last reason', async () => {
    const response = await report({ quality: 2, seq: 3, governor: GOVERNOR });
    expect(response.status, response.text).toBe(204);
    const call = h.db.rpcCalls.find((entry) => entry.fn === R1_MEET_TILE_REPORT_RPC)!;
    expect(call.args.p_report).toEqual({ ...REPORT, quality: 2, seq: 3, governor: GOVERNOR });
    expect(tileLines(infoLines()).map((line) => line.error_type)).toEqual(['glow_q2_meter_meter_d3_cost']);
    // A later report from an old cached page leaves the stored section as it was.
    await report({ seq: 4 });
    expect(stored.get(MEET_BOOKING)).toMatchObject({ reports: 2, gov_drops: 3, gov_last_drop: 'cost', gov_ceiling: 2 });
    expectNoSecretsLogged();
  });

  it('new page, API from before 0160: the body with `governor` is refused 400, the same report without it is accepted', () => {
    // The pre-0160 schema is exactly this one without `governor` (same keys, same strictness).
    const before = r1MeetTileReportSchema.omit({ governor: true }).strict();
    const body = { ticket: MEET_TICKET, ...REPORT, governor: GOVERNOR };
    expect(before.safeParse(body).success).toBe(false);
    const { governor: _section, ...withoutSection } = body;
    expect(before.safeParse(withoutSection).success).toBe(true);
    // And this API takes both.
    expect(r1MeetTileReportSchema.safeParse(body).success).toBe(true);
    expect(r1MeetTileReportSchema.safeParse(withoutSection).success).toBe(true);
  });

  const bad: Array<[string, unknown]> = [
    ['an unknown key in the section', { ...GOVERNOR, caption: 'hello' }],
    ['a missing key in the section', (() => { const { l4_s: _l, ...rest } = GOVERNOR; return rest; })()],
    ['an unknown reason', { ...GOVERNOR, last_drop: 'heat' }],
    ['a ceiling of 0', { ...GOVERNOR, ceiling: 0 }],
    ['a ceiling of 5', { ...GOVERNOR, ceiling: 5 }],
    ['too many drops', { ...GOVERNOR, drops: 101 }],
    ['a fractional cost', { ...GOVERNOR, l0_ms: 2.5 }],
    ['seconds over a day', { ...GOVERNOR, l2_s: 86_401 }],
    ['a drop with no reason', { ...GOVERNOR, last_drop: null }],
    ['a drop with no time', { ...GOVERNOR, first_drop_s: null }],
    ['no drop with a reason', { ...GOVERNOR, drops: 0 }],
    ['a null section', null],
    ['a section that is a word', 'cost'],
  ];
  it.each(bad)('%s: 400 invalid_request, nothing read', async (_name, governor) => {
    const response = await report({ governor });
    expect(response.status, response.text).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_request' });
    expect(h.db.rpcCalls).toEqual([]);
  });

  it('a tile that never dropped: no reason, no time, no ceiling, and the word says d0_none', async () => {
    const quiet = { ...GOVERNOR, drops: 0, climbs: 0, last_drop: null, ceiling: null, first_drop_s: null, first_drop_live_s: null };
    expect((await report({ governor: quiet })).status).toBe(204);
    expect(tileLines(infoLines()).map((line) => line.error_type)).toEqual(['glow_q0_meter_meter_d0_none']);
  });

  it('every word it can log is still a safe identifier of at most 64 characters, and the largest body fits the 2 KB cap', () => {
    const widest = { ...GOVERNOR, drops: R1_MEET_TILE_GOVERNOR_COUNT_MAX, last_drop: 'interval' };
    for (const fallback of [...R1_MEET_TILE_FALLBACKS, null]) {
      for (const governor of [widest, undefined]) {
        const word = r1MeetTileReportWord({ ...REPORT, tile: 'classic', fallback, governor } as never);
        expect(word, word).toMatch(/^[a-z0-9_]{1,64}$/);
      }
    }
    expect(r1MeetTileReportWord({ ...REPORT, tile: 'classic', fallback: 'canvas_unsupported', governor: widest } as never))
      .toBe('classic_fallback_canvas_unsupported_d100_interval');
    const largest = {
      ticket: 'x'.repeat(128), ...REPORT, tile: 'classic', fallback: 'canvas_unsupported', quality: 4, frame_ms: 10_000,
      interval_ms: 10_000, raf_ms: 10_000, fx_ms: 10_000, orb_ms: 10_000, levels: 'reported', meeting_levels: 'reported',
      viewport_w: 10_000, viewport_h: 10_000, dpr_x100: 1_000, cores: 256, stage: 'unavailable', uptime_s: 86_400, seq: 30,
      governor: { ...widest, climbs: 100, ceiling: 4, first_drop_s: 86_400, first_drop_live_s: 86_400, l0_s: 86_400,
        l1_s: 86_400, l2_s: 86_400, l3_s: 86_400, l4_s: 86_400, l0_ms: 10_000, l1_ms: 10_000, l2_ms: 10_000, l3_ms: 10_000 },
    };
    expect(r1MeetTileReportSchema.safeParse(largest).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeLessThan(2048);
  });
});

describe('8. the audio section (0161, 2026-12-07) and the rollout orders', () => {
  /** The schema of the API live before 0161: this one without `audio` (same keys, same strictness). */
  const beforeAudio = r1MeetTileReportSchema.omit({ audio: true }).strict();
  /** The schema of an API from before 0160: without both sections. */
  const beforeGovernor = r1MeetTileReportSchema.omit({ audio: true, governor: true }).strict();
  const full = { ticket: MEET_TICKET, ...REPORT, governor: GOVERNOR, audio: AUDIO };
  const { audio: _a, ...governorOnly } = full;
  const { audio: _b, governor: _g, ...plain } = full;

  it('new page, new API: the section is stored whole and the word carries its loss and concealment buckets', async () => {
    const response = await report({ quality: 2, seq: 3, governor: GOVERNOR, audio: AUDIO });
    expect(response.status, response.text).toBe(204);
    const call = h.db.rpcCalls.find((entry) => entry.fn === R1_MEET_TILE_REPORT_RPC)!;
    expect(call.args.p_report.audio).toEqual(AUDIO);
    expect(stored.get(MEET_BOOKING)).toMatchObject({ audio_samples: 38, audio_loss_x100: 99, audio_worst_x100: 412 });
    expect(tileLines(infoLines()).map((line) => line.error_type)).toEqual(['glow_q2_meter_meter_d3_cost_a11']);
    // A later report without it (an old cached page, or one re-sent after a 400) keeps the stored section.
    await report({ seq: 4 });
    expect(stored.get(MEET_BOOKING)).toMatchObject({ reports: 2, audio_samples: 38, gov_drops: 3 });
    expectNoSecretsLogged();
  });

  it('old page, new API: a body without `audio` (with or without `governor`) is accepted as before', () => {
    expect(r1MeetTileReportSchema.safeParse(governorOnly).success).toBe(true);
    expect(r1MeetTileReportSchema.safeParse(plain).success).toBe(true);
    // The classic tile sends audio without governor.
    expect(r1MeetTileReportSchema.safeParse({ ...plain, audio: AUDIO }).success).toBe(true);
  });

  it('new page, the API live before 0161: 400 to the body with `audio`, and the governor report it understands is accepted', () => {
    expect(beforeAudio.safeParse(full).success).toBe(false);
    expect(beforeAudio.safeParse(governorOnly).success).toBe(true);
    expect(beforeAudio.safeParse({ ...plain, audio: AUDIO }).success).toBe(false);
    expect(beforeAudio.safeParse(plain).success).toBe(true);
  });

  it('new page, an API from before 0160: 400 to `audio`, 400 to `governor`, and the plain report is accepted', () => {
    expect(beforeGovernor.safeParse(full).success).toBe(false);
    expect(beforeGovernor.safeParse(governorOnly).success).toBe(false);
    expect(beforeGovernor.safeParse(plain).success).toBe(true);
  });

  const bad: Array<[string, unknown]> = [
    ['an unknown key in the section', { ...AUDIO, device: 'Speakers (Realtek)' }],
    ['a missing key in the section', (() => { const { jb_ms: _j, ...rest } = AUDIO; return rest; })()],
    ['a loss above 100 %', { ...AUDIO, loss_x100: 10_001 }],
    ['a negative count', { ...AUDIO, packets_lost: -1 }],
    ['a fractional jitter', { ...AUDIO, jitter_ms: 4.5 }],
    ['a string number', { ...AUDIO, samples: '38' }],
    ['more samples than the bound', { ...AUDIO, samples: R1_MEET_TILE_AUDIO_BOUNDS.samples + 1 }],
    ['a worst window with no time', { ...AUDIO, worst_at_live_s: null }],
    ['a worst time with no window', { ...AUDIO, worst_x100: null }],
    ['playout glitches with no count', { ...AUDIO, playout_synth_x100: 5 }],
    ['long tasks with no total', { ...AUDIO, long_task_ms: null }],
    ['a null section', null],
    ['a section that is a word', 'crackly'],
  ];
  it.each(bad)('%s: 400 invalid_request, nothing read', async (_name, audio) => {
    const response = await report({ audio });
    expect(response.status, response.text).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_request' });
    expect(h.db.rpcCalls).toEqual([]);
  });

  it('a live page that never read her audio: zero samples, and the word says _axx', async () => {
    const none = {
      ...AUDIO, samples: 0, packets_received: 0, packets_lost: 0, loss_x100: 0, jitter_ms: 0, jitter_ms_max: 0,
      conceal_x100: 0, conceal_events: 0, worst_x100: null, worst_at_live_s: null, jb_ms: null,
    };
    expect((await report({ audio: none })).status).toBe(204);
    expect(tileLines(infoLines()).map((line) => line.error_type)).toEqual(['glow_q0_meter_meter_axx']);
  });

  it('the buckets: under 0.5 %, under 2 %, under 5 %, and 5 % or more', () => {
    expect([0, 49, 50, 199, 200, 499, 500, 10_000].map(r1MeetTileAudioBucket)).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    const word = (audio: Record<string, unknown>) => r1MeetTileReportWord({ ...REPORT, audio } as never);
    expect(word({ ...AUDIO, loss_x100: 0, conceal_x100: 600 })).toBe('glow_q0_meter_meter_a03');
    expect(word({ ...AUDIO, loss_x100: 250, conceal_x100: 20 })).toBe('glow_q0_meter_meter_a20');
  });

  it('every word it can log is still a safe identifier of at most 64 characters, and the largest body fits the 2 KB cap', () => {
    const widest = { ...GOVERNOR, drops: R1_MEET_TILE_GOVERNOR_COUNT_MAX, last_drop: 'interval' };
    for (const fallback of [...R1_MEET_TILE_FALLBACKS, null]) {
      for (const governor of [widest, undefined]) {
        for (const audio of [AUDIO, { ...AUDIO, samples: 0 }, { ...AUDIO, loss_x100: 10_000, conceal_x100: 10_000 }, undefined]) {
          const word = r1MeetTileReportWord({ ...REPORT, tile: 'classic', fallback, governor, audio } as never);
          expect(word, word).toMatch(/^[a-z0-9_]{1,64}$/);
        }
      }
    }
    expect(r1MeetTileReportWord({ ...REPORT, tile: 'classic', fallback: 'canvas_unsupported', governor: widest, audio: AUDIO } as never))
      .toBe('classic_fallback_canvas_unsupported_d100_interval_a11');
    const b = R1_MEET_TILE_AUDIO_BOUNDS;
    const largest = {
      ticket: 'x'.repeat(128), ...REPORT, tile: 'classic', fallback: 'canvas_unsupported', quality: 4, frame_ms: 10_000,
      interval_ms: 10_000, raf_ms: 10_000, fx_ms: 10_000, orb_ms: 10_000, levels: 'reported', meeting_levels: 'reported',
      viewport_w: 10_000, viewport_h: 10_000, dpr_x100: 1_000, cores: 256, stage: 'unavailable', uptime_s: 86_400, seq: 30,
      governor: { ...widest, climbs: 100, ceiling: 4, first_drop_s: 86_400, first_drop_live_s: 86_400, l0_s: 86_400,
        l1_s: 86_400, l2_s: 86_400, l3_s: 86_400, l4_s: 86_400, l0_ms: 10_000, l1_ms: 10_000, l2_ms: 10_000, l3_ms: 10_000 },
      audio: {
        samples: b.samples, packets_received: b.packets, packets_lost: b.packets, loss_x100: b.x100, jitter_ms: b.ms,
        jitter_ms_max: b.ms, conceal_x100: b.x100, conceal_events: b.events, worst_x100: b.x100, worst_at_live_s: b.seconds,
        jb_ms: b.ms, playout_synth_x100: b.x100, playout_synth_events: b.events, long_tasks: b.events, long_task_ms: b.longTaskMs,
      },
    };
    expect(r1MeetTileReportSchema.safeParse(largest).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeLessThan(2048);
  });

  it('through createApp: the largest body with both sections is not refused by the 2 KB cap', async () => {
    process.env.R1_MEET_ENABLED = 'true';
    setRateLimitStore(new MemoryRateLimitStore());
    const app = createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', auditSinkOverride: async () => undefined });
    const body = { ticket: 'x'.repeat(128), ...REPORT, governor: GOVERNOR, audio: { ...AUDIO, long_task_ms: R1_MEET_TILE_AUDIO_BOUNDS.longTaskMs } };
    const response = await request(app).post(ROUTE).send(body);
    expect(response.status).not.toBe(413);
  });
});
