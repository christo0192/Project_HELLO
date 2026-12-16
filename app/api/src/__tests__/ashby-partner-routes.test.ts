/**
 * M042 part A, and part B slice S3: the Ashby partner API routes (integrations/ashby-partner/routes.ts)
 * on a bare Express app with the in-memory store (support/ashby-partner-fake-store.ts).
 *
 * Part A: dark is a 404 with zero store calls for every route and any body; the auth matrix (both
 * Basic shapes, wrong secret, unknown key id, revoked key, suspended and revoked connection,
 * malformed headers, the per-IP failure bucket before any lookup, the per-key bucket, last_used_at
 * throttling); tenant scoping (list, start, cancel); the 32 kB body limit.
 *
 * Slice S3 (the start on /book): a partner start and a home start write an invitation (no round),
 * ONE outbox row and ONE mail job; `mail_unavailable` with the mail switch, provider or invitation
 * key missing, writing nothing; an unusable address writes nothing; every guard in order with its
 * exact message; every SQL refusal code mapped to its message (a privacy hold shows one generic
 * one); replay versus 409; the start never calls the browser function; the invitation token, the
 * link and the address appear in no response, log line or request-log row. Cancel reads the
 * current booking and round through the view: before booking, with a live round, after
 * completion, twice, across tenants, a booking landing while it closes, and a `browser` row.
 *
 * The SQL executes only in CI: app/supabase/tests/ashby_partner_*_assert.sql.
 */
import { readFileSync, existsSync } from 'node:fs';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { START_REFUSAL_MESSAGES } from '../integrations/ashby-partner/errors.js';
import {
  mintPartnerInviteToken,
  partnerEmailHmac,
  partnerInviteLink,
} from '../integrations/ashby-partner/invite-token.js';
import { START_INVITATION_REFUSALS } from '../integrations/ashby-partner/store.js';
import {
  APP_1,
  CONN_A,
  CONN_B,
  CONN_H,
  MOUNT,
  NOW_MS,
  TYPE_A,
  TYPE_A_OFF,
  TYPE_B,
  TYPE_H,
  TYPE_NAME,
  appId,
  basicPass,
  basicUser,
  partnerWorld,
  startBody,
  type PartnerWorld,
} from './support/ashby-partner-world.js';

const ROUTES = ['assessment.list', 'assessment.start', 'assessment.cancel'] as const;
const UNAUTHORIZED = { success: false, errors: ['unauthorized'], errorInfo: { code: 'unauthorized' } };
const RATE_LIMITED = { success: false, errors: ['rate_limited'], errorInfo: { code: 'rate_limited' } };

let w: PartnerWorld;
beforeEach(() => {
  setRateLimitStore(new MemoryRateLimitStore());
  w = partnerWorld();
});

const post = (route: string, auth: string | null, body: unknown = {}) => {
  const r = request(w.app).post(`${MOUNT}/${route}`);
  if (auth !== null) r.set('Authorization', auth);
  return r.send(body as object);
};
const list = (key = w.keyA) => post('assessment.list', basicUser(key));
const start = (body: unknown = startBody(), key = w.keyA) => post('assessment.start', basicUser(key), body);
const cancel = (id: string, key = w.keyA) => post('assessment.cancel', basicUser(key), { assessment_id: id });

// ── Dark ────────────────────────────────────────────────────────────────────

describe('dark (ASHBY_PARTNER_ENABLED not true)', () => {
  beforeEach(() => { w.env.enabled = false; });

  it.each(ROUTES)('%s answers an empty 404 and makes no store call, even with a valid key', async (route) => {
    const res = await post(route, basicUser(w.keyA), route === 'assessment.start' ? startBody() : {});
    expect(res.status).toBe(404);
    expect(res.text).toBe('');
    expect(w.store.calls).toEqual([]);
    expect(w.lines).toEqual([]);
  });

  it('reads no body: a 100 kB body is still the empty 404, not a 413', async () => {
    const res = await post('assessment.start', basicUser(w.keyA), { pad: 'x'.repeat(100_000) });
    expect(res.status).toBe(404);
    expect(w.store.calls).toEqual([]);
  });

  it('any other method or path under the prefix is the same 404 and never falls through', async () => {
    for (const res of [
      await request(w.app).get(`${MOUNT}/assessment.list`),
      await request(w.app).post(`${MOUNT}/customFields.fetch`).send({}),
      await request(w.app).delete(`${MOUNT}/`),
    ]) {
      expect(res.status).toBe(404);
      expect(res.text).toBe('');
    }
    expect(w.store.calls).toEqual([]);
  });
});

describe('enabled, other paths', () => {
  it('an unknown path or method is an empty 404 with no store call and no fall-through', async () => {
    const res = await request(w.app).get(`${MOUNT}/assessment.list`).set('Authorization', basicUser(w.keyA));
    expect(res.status).toBe(404);
    expect(res.text).toBe('');
    const other = await request(w.app).post(`${MOUNT}/assessment.update`).send({});
    expect(other.status).toBe(404);
    expect(w.store.calls).toEqual([]);
  });
});

// ── Authentication ──────────────────────────────────────────────────────────

describe('authentication', () => {
  it('accepts the key as the Basic username with an empty password (Ashby convention)', async () => {
    const res = await post('assessment.list', basicUser(w.keyA));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('accepts the key as the Basic password with an empty username', async () => {
    const res = await post('assessment.list', basicPass(w.keyA));
    expect(res.status).toBe(200);
  });

  it('a second active key of the same connection works too', async () => {
    expect((await list(w.keyA2)).status).toBe(200);
  });

  it('the wrong secret for a real key id is the uniform 401 (after one lookup)', async () => {
    const wrong = `${w.keyA.slice(0, -4)}AAAA`;
    const res = await post('assessment.list', basicUser(wrong));
    expect(res.status).toBe(401);
    expect(res.body).toEqual(UNAUTHORIZED);
    expect(res.headers['www-authenticate']).toBe('Basic realm="ashby-partner"');
    expect(w.store.calls.filter((c) => c === 'findKey')).toHaveLength(1);
  });

  it('an unknown key id is the same 401 and still does the lookup and the hash', async () => {
    const unknown = `hlp_aaaaaaaaaaaa_${'B'.repeat(43)}`;
    const res = await post('assessment.list', basicUser(unknown));
    expect(res.status).toBe(401);
    expect(res.body).toEqual(UNAUTHORIZED);
    expect(w.store.calls).toContain('findKey');
  });

  it('a revoked key is the same 401', async () => {
    [...w.store.keys.values()].find((k) => k.connectionId === CONN_A)!.status = 'revoked';
    const res = await list(w.keyA);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(UNAUTHORIZED);
  });

  it.each(['suspended', 'revoked'])('a %s connection is the same 401', async (status) => {
    w.store.connections.get(CONN_A)!.status = status;
    const res = await list(w.keyA);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(UNAUTHORIZED);
  });

  it('a sandbox connection is accepted', async () => {
    expect((await list(w.keyB)).status).toBe(200);
  });

  it.each([
    ['no header', null],
    ['Bearer', `Bearer ${'x'.repeat(20)}`],
    ['Basic with no colon', `Basic ${Buffer.from('justtext').toString('base64')}`],
    ['both username and password', `Basic ${Buffer.from('hlp_aaaaaaaaaaaa_x:pw').toString('base64')}`],
    ['empty both', `Basic ${Buffer.from(':').toString('base64')}`],
    ['not a key shape', basicUser('sk-not-our-key')],
    ['not base64', 'Basic !!!!'],
  ])('a malformed header (%s) is the uniform 401 with no lookup', async (_label, header) => {
    const res = await post('assessment.list', header as string | null);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(UNAUTHORIZED);
    expect(w.store.calls).not.toContain('findKey');
  });

  it('the 401 is recorded with a null connection; the header never reaches a log or row', async () => {
    const header = basicUser(`hlp_aaaaaaaaaaaa_${'C'.repeat(43)}`);
    await post('assessment.list', header);
    expect(w.store.logs).toEqual([expect.objectContaining({ connectionId: null, endpoint: 'assessment.list', outcome: 'unauthorized', httpStatus: 401 })]);
    const everything = JSON.stringify([w.lines, w.store.logs]);
    expect(everything).not.toContain('CCCCCCCC');
    expect(everything).not.toContain('aaaaaaaaaaaa');
    expect(everything).not.toContain('203.0.113.7');
    expect(w.store.logs[0]!.ipHash).toMatch(/^[a-f0-9]{64}$/);
  });

  /** The real key id of key A with a wrong secret. */
  const wrongA = () => `${w.keyA.slice(0, -4)}${w.keyA.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;
  const fail10 = async (header: string | null) => {
    for (let i = 0; i < 10; i += 1) expect((await post('assessment.list', header)).status).toBe(401);
  };

  it('ten failures for key id A from one IP: the 11th for A is 429 before any lookup or log row, and it refills', async () => {
    await fail10(basicUser(wrongA()));
    const lookups = w.store.calls.filter((c) => c === 'findKey').length;
    const logged = w.store.logs.length;
    const res = await post('assessment.list', basicUser(w.keyA));
    expect(res.status).toBe(429);
    expect(res.body).toEqual(RATE_LIMITED);
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(w.store.calls.filter((c) => c === 'findKey').length).toBe(lookups);
    expect(w.store.logs.length).toBe(logged);
    w.clock.now += 60_000;
    expect((await list(w.keyA)).status).toBe(200);
  });

  it('ten failures for key id A do not delay a valid key B (another customer) from the same IP', async () => {
    await fail10(basicUser(wrongA()));
    expect((await list(w.keyB)).status).toBe(200);
  });

  it('ten malformed headers from one IP do not delay a valid key from that IP, but further malformed ones are 429', async () => {
    await fail10(`Bearer ${'x'.repeat(20)}`);
    expect((await list(w.keyA)).status).toBe(200);
    const res = await post('assessment.list', 'Basic !!!!');
    expect(res.status).toBe(429);
  });

  it('a different IP is unaffected by ten failures for key id A', async () => {
    await fail10(basicUser(wrongA()));
    w.ip.value = '198.51.100.9';
    expect((await list(w.keyA)).status).toBe(200);
  });

  it('inventing a new key id per request is stopped by the 120-a-minute IP ceiling, before any lookup', async () => {
    for (let i = 0; i < 120; i += 1) {
      const id = [...i.toString(32).padStart(12, '0')].map((c) => 'abcdefghijklmnopqrstuvwxyz234567'[parseInt(c, 32)]).join('');
      expect((await post('assessment.list', basicUser(`hlp_${id}_${'E'.repeat(43)}`))).status).toBe(401);
    }
    const lookups = w.store.calls.filter((c) => c === 'findKey').length;
    const res = await post('assessment.list', basicUser(`hlp_zzzzzzzzzzzz_${'E'.repeat(43)}`));
    expect(res.status).toBe(429);
    expect(w.store.calls.filter((c) => c === 'findKey').length).toBe(lookups);
  });

  it('a key may make 60 requests a minute; the 61st is 429 and recorded against its connection', async () => {
    for (let i = 0; i < 60; i += 1) expect((await list()).status).toBe(200);
    const res = await list();
    expect(res.status).toBe(429);
    expect(res.body).toEqual(RATE_LIMITED);
    expect(w.store.logs.at(-1)).toMatchObject({ connectionId: CONN_A, outcome: 'rate_limited', httpStatus: 429 });
    // The other key of the same connection has its own bucket.
    expect((await list(w.keyA2)).status).toBe(200);
  });

  it('last_used_at is written at most once a minute per key', async () => {
    await list();
    await list();
    await list();
    await new Promise((r) => setImmediate(r));
    expect(w.store.touches).toHaveLength(1);
    w.clock.now += 61_000;
    await list();
    await new Promise((r) => setImmediate(r));
    expect(w.store.touches).toHaveLength(2);
  });

  it('a failing key lookup is a closed 500, with no internal text', async () => {
    w.store.failing.add('findKey');
    const res = await list();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, errors: ['internal_error'], errorInfo: { code: 'internal_error' } });
  });
});

// ── assessment.list ────────────────────────────────────────────────────────

describe('assessment.list', () => {
  it('returns only this connection\'s active types, in Ashby\'s shape', async () => {
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      success: true,
      results: [{ assessment_type_id: TYPE_A, name: TYPE_NAME, description: 'A 20 minute mock sales call.' }],
    });
    const b = await list(w.keyB);
    expect(b.body.results).toEqual([{ assessment_type_id: TYPE_B, name: TYPE_NAME, description: '' }]);
  });

  it('is empty when ASHBY_PARTNER_PRODUCTS lacks r1, without reading types', async () => {
    w.env.products.clear();
    const res = await list();
    expect(res.body).toEqual({ success: true, results: [] });
    expect(w.store.calls).not.toContain('listActiveTypes');
  });

  it('is empty when the connection has not switched r1 on', async () => {
    w.store.connections.get(CONN_A)!.products = [];
    expect((await list()).body).toEqual({ success: true, results: [] });
  });

  it('a malformed JSON body is a 200 invalid_json envelope', async () => {
    const res = await request(w.app).post(`${MOUNT}/assessment.list`).set('Authorization', basicUser(w.keyA))
      .set('Content-Type', 'application/json').send('{"not json');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: false, errors: ['invalid_json'], errorInfo: { code: 'invalid_json' } });
  });
});

// ── assessment.start (slice S3: a /book invitation) ─────────────────────────

const msg = (code: keyof typeof START_REFUSAL_MESSAGES) => ({ message: START_REFUSAL_MESSAGES[code] });
const homeBody = (n = 1, over: Parameters<typeof startBody>[0] = {}) => startBody({ type: TYPE_H, application: appId(n), ...over });
const startHome = (body: unknown = homeBody(), key = w.keyH) => post('assessment.start', basicUser(key), body);
const homeApplicant = (n = 1) => w.store.addHomeApplicant(appId(n), `home-${n}@example.com`);
const INVITED = (id: string) => ({
  success: true,
  results: {
    assessment_id: id,
    update_request: {
      assessment_id: id,
      timestamp: NOW_MS,
      assessment_status: { identifier: 'status', label: 'Status', type: 'string', value: 'Invited' },
    },
  },
});
/** Nothing was written: no assessment, candidate, outbox row or job. */
const nothingWritten = () => {
  expect(w.store.assessments.size).toBe(0);
  expect([...w.store.candidates.values()].filter((c) => c.atsSource === 'ashby_partner')).toHaveLength(0);
  expect(w.store.outbox).toHaveLength(0);
  expect(w.store.jobs).toHaveLength(0);
};

describe('assessment.start: a partner connection', () => {
  it('starts: 200 with the id and the inline Invited update; an open invitation, ONE outbox row, ONE mail job, no round', async () => {
    const inviteId = '6a00b000-0000-4000-8000-000000000001';
    w.inviteIds.push(inviteId);
    const res = await start();
    expect(res.status).toBe(200);
    const id = res.body.results.assessment_id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).toEqual(INVITED(id));
    const stored = w.store.assessments.get(id)!;
    expect(stored).toMatchObject({
      connectionId: CONN_A, typeId: TYPE_A, applicationId: APP_1, state: 'active', channel: 'book', origin: 'partner',
      inviteId, inviteGeneration: 1, inviteExpiresAtMs: NOW_MS + 168 * 3600_000, inviteEmail: 'asha.example@example.com',
      roundId: null,
    });
    expect(w.store.rounds.size).toBe(0);
    const candidate = w.store.candidates.get(stored.candidateId)!;
    expect(candidate).toMatchObject({ name: 'Asha Example', email: 'asha.example@example.com', atsSource: 'ashby_partner', atsExternalId: 'cand-example-0001', status: 'new' });
    expect(w.store.outboxOf(id)).toEqual([expect.objectContaining({ purpose: 'invite', seq: 1, status: 'pending' })]);
    expect(w.store.mailJobsOf(id)).toEqual([expect.objectContaining({ name: 'ashby-partner-mail', dedup: `ashby-partner:mail:${w.store.outboxOf(id)[0]!.id}` })]);
    expect(w.store.logs.at(-1)).toMatchObject({ connectionId: CONN_A, endpoint: 'assessment.start', outcome: 'started', httpStatus: 200 });
  });

  it('a sandbox connection starts the same way', async () => {
    const res = await start(startBody({ type: TYPE_B }), w.keyB);
    expect(res.status).toBe(200);
    expect(w.store.assessments.get(res.body.results.assessment_id)).toMatchObject({ connectionId: CONN_B, origin: 'partner', channel: 'book' });
  });

  it('the invitation address is normalised as /book does; the candidate keeps the address as sent', async () => {
    const res = await start(startBody({ email: 'Asha.Example@Example.COM' }));
    const stored = w.store.assessments.get(res.body.results.assessment_id)!;
    expect(stored.inviteEmail).toBe('asha.example@example.com');
    expect(w.store.startArgs[0]).toMatchObject({ candidateEmail: 'Asha.Example@Example.COM', inviteEmail: 'asha.example@example.com' });
  });

  it('passes the suppression HMACs under the current key, and the previous key when one is set', async () => {
    await start();
    expect(w.store.startArgs[0]!.suppressionHmacs).toEqual([partnerEmailHmac('asha.example@example.com', w.mail.key!)]);
    w.mail.previous = Buffer.alloc(32, 6);
    await start(startBody({ application: appId(2) }));
    expect(w.store.startArgs[1]!.suppressionHmacs).toEqual([
      partnerEmailHmac('asha.example@example.com', w.mail.key!),
      partnerEmailHmac('asha.example@example.com', w.mail.previous),
    ]);
  });

  it('an address suppressed under the PREVIOUS key is still refused (a key rotation loses nothing)', async () => {
    const old = Buffer.alloc(32, 6);
    w.store.suppressed.add(partnerEmailHmac('asha.example@example.com', old)!);
    w.mail.previous = old;
    const res = await start();
    expect(res.status).toBe(422);
    expect(res.body).toEqual(msg('email_suppressed'));
    nothingWritten();
  });

  it('a fresh random invitation id per start', async () => {
    await start();
    await start(startBody({ application: appId(2) }));
    const [x, y] = w.store.startArgs.map((a) => a.inviteId);
    expect(x).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(y).not.toBe(x);
  });

  it('keeps only what it needs: no hiring team, URLs or additional fields reach the store', async () => {
    await start();
    const args = JSON.stringify(w.store.startArgs);
    expect(args).not.toContain('riya.example');
    expect(args).not.toContain('Recruiter');
    expect(args).not.toContain('ashbyhq.com');
    expect(args).not.toContain('india_location');
    expect(args).not.toContain('REQ-EXAMPLE-1');
    expect(w.store.startArgs[0]).toMatchObject({ jobName: 'Inside Sales Associate', jobId: 'job-example-0001', r1Enabled: true });
  });
});

describe('assessment.start: the home connection', () => {
  it('adopts the imported candidate: no new candidate row, home origin, no invitation id, ONE outbox row, ONE mail job', async () => {
    const cand = homeApplicant(1);
    const before = w.store.candidates.size;
    const res = await startHome();
    expect(res.status).toBe(200);
    const id = res.body.results.assessment_id;
    expect(res.body).toEqual(INVITED(id));
    expect(w.store.candidates.size).toBe(before);
    expect(w.store.assessments.get(id)).toMatchObject({
      connectionId: CONN_H, candidateId: cand, origin: 'home_link', channel: 'book', inviteId: null, roundId: null,
      inviteEmail: 'asha.example@example.com',
    });
    expect(w.store.outboxOf(id)).toHaveLength(1);
    expect(w.store.mailJobsOf(id)).toHaveLength(1);
  });

  it('an application the custom integration has not imported: home_not_imported', async () => {
    const res = await startHome();
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'HIKU has not received this application yet. Check that the job is set up for AI interviews in HIKU, wait a minute, then try again.' });
    nothingWritten();
  });

  it.each([
    ['mapping_unavailable', 'This job is not set up for AI interviews in HIKU.'],
    ['already_booked', 'This candidate already has a HIKU interview booked.'],
    ['dsar_hold', 'This candidate cannot be invited right now.'],
    ['candidate_ineligible', 'This candidate cannot be invited right now.'],
    ['disabled', 'AI interviews are paused. Please try again later.'],
    ['paused', 'AI interviews are paused. Please try again later.'],
    ['phone_engagement_active', 'This candidate has an AI phone screening in progress.'],
    ['phone_assessment_pending', 'This candidate has an AI phone screening in progress.'],
    ['application_unknown', 'This mock call interview could not be started. Please contact support.'],
    ['role_not_configured', 'This mock call interview could not be started. Please contact support.'],
    ['consent_template_unavailable', 'This mock call interview could not be started. Please contact support.'],
  ])('the /book precheck refusal %s -> 422 "%s", nothing written', async (code, message) => {
    homeApplicant(1);
    w.store.homePrecheck = () => code;
    const res = await startHome();
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message });
    expect(w.store.assessments.size).toBe(0);
    expect(w.store.outbox).toHaveLength(0);
    expect(w.store.logs.at(-1)!.outcome).toBe(code);
  });

  it('capacity_exhausted is not a start refusal (capacity is taken at booking)', async () => {
    homeApplicant(1);
    w.store.homePrecheck = () => 'capacity_exhausted';
    expect((await startHome()).status).toBe(200);
  });

  it('an imported application whose id is not UUID-shaped cannot be booked: application_id_unbookable', async () => {
    w.store.addHomeApplicant('home-app-not-a-uuid', 'home-x@example.com');
    const res = await startHome(startBody({ type: TYPE_H, application: 'home-app-not-a-uuid' }));
    expect(res.body).toEqual({ message: 'This application cannot be invited to HIKU.' });
  });

  it('replays and answers 409 exactly like a partner start', async () => {
    homeApplicant(1);
    const first = await startHome();
    const replay = await startHome();
    expect(replay.body.results.assessment_id).toBe(first.body.results.assessment_id);
    expect((await startHome(homeBody(1, { jobName: 'Another job title' }))).status).toBe(409);
    expect(w.store.outbox).toHaveLength(1);
    expect(w.store.jobs).toHaveLength(1);
  });
});

describe('assessment.start: the invitation mail must be sendable', () => {
  const cases: Array<[string, (x: PartnerWorld) => void]> = [
    ['ASHBY_PARTNER_MAIL_ENABLED off', (x) => { x.mail.enabled = false; }],
    ['no mail provider', (x) => { x.mail.provider = null; }],
    ['no sender address', (x) => { x.mail.from = null; }],
    ['no usable HIKU_INVITE_KEY', (x) => { x.mail.key = null; }],
  ];

  it.each(cases)('%s: 422 mail_unavailable, no store start, nothing written (partner and home)', async (_label, off) => {
    homeApplicant(1);
    off(w);
    for (const res of [await start(), await startHome()]) {
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message: 'HIKU cannot send invitations right now. Please try again later.' });
    }
    expect(w.store.calls).not.toContain('startR1Invitation');
    nothingWritten();
    expect(w.store.logs.map((l) => l.outcome)).toEqual(['mail_unavailable', 'mail_unavailable']);
  });

  it('guards 1 and 2 still answer first', async () => {
    w.mail.enabled = false;
    expect((await start(startBody({ type: TYPE_B }))).body).toEqual(msg('type_unavailable'));
    expect((await start(startBody({ status: 'Archived' }))).body).toEqual(msg('application_not_active'));
  });

  it('a mail switched back on starts normally', async () => {
    w.mail.enabled = false;
    expect((await start()).status).toBe(422);
    w.mail.enabled = true;
    expect((await start()).status).toBe(200);
  });
});

describe('assessment.start: the address', () => {
  it.each([
    ['a zero-width character', 'asha​.example@example.com'],
    ['a soft hyphen', 'asha­@example.com'],
  ])('an address with %s passes the schema but not /book normalisation: 422 incomplete (candidate.email), nothing written', async (_label, email) => {
    const res = await start(startBody({ email }));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'The request from Ashby was incomplete (candidate.email).' });
    expect(w.store.calls).not.toContain('startR1Invitation');
    nothingWritten();
    expect(w.store.logs.at(-1)!.outcome).toBe('invalid_input');
  });
});

describe('assessment.start: validation', () => {
  it.each([
    ['candidate.email', (b: any) => { delete b.candidate.email; }],
    ['candidate.email', (b: any) => { b.candidate.email = 'not an email'; }],
    ['candidate.first_name', (b: any) => { b.candidate.first_name = ''; }],
    ['candidate.ashby_profile_url', (b: any) => { b.candidate.ashby_profile_url = 'https://evil.example.com/x'; }],
    ['candidate.ashby_profile_url', (b: any) => { b.candidate.ashby_profile_url = 'http://app.ashbyhq.com/x'; }],
    ['candidate.ashby_profile_url', (b: any) => { b.candidate.ashby_profile_url = 'https://u:p@app.ashbyhq.com/x'; }],
    ['job.ashby_job_url', (b: any) => { b.job.ashby_job_url = 'https://ashbyhq.com.evil.example/x'; }],
    ['application.status', (b: any) => { b.application.status = 'active'; }],
    ['assessment_type_id', (b: any) => { b.assessment_type_id = 'not-a-uuid'; }],
    ['job', (b: any) => { delete b.job; }],
    ['application.ashby_id', (b: any) => { b.application.ashby_id = 'x'.repeat(257); }],
  ])('422 "incomplete (%s)" and no store work', async (field, mutate) => {
    const body = startBody();
    mutate(body);
    const res = await start(body);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: `The request from Ashby was incomplete (${field}).` });
    expect(w.store.calls).not.toContain('startR1Invitation');
    expect(w.store.calls).not.toContain('findType');
  });

  it('a body that is not an object, or malformed JSON, is "incomplete (body)"', async () => {
    const res = await request(w.app).post(`${MOUNT}/assessment.start`).set('Authorization', basicUser(w.keyA))
      .set('Content-Type', 'application/json').send('{"x":');
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'The request from Ashby was incomplete (body).' });
    const arr = await start([1, 2]);
    expect(arr.body).toEqual({ message: 'The request from Ashby was incomplete (body).' });
  });

  it('never echoes input in the message', async () => {
    const body = startBody();
    (body.candidate as any).email = '<script>@x';
    const res = await start(body);
    expect(JSON.stringify(res.body)).not.toContain('script');
  });
});

describe('assessment.start: guards, in order', () => {
  it('1: another connection\'s type reads exactly like a type that does not exist', async () => {
    const foreign = await start(startBody({ type: TYPE_B }));
    const missing = await start(startBody({ type: '6a000000-0000-4000-8000-0000000000ee' }));
    expect(foreign.status).toBe(422);
    expect(foreign.body).toEqual(msg('type_unavailable'));
    expect(missing.body).toEqual(foreign.body);
    expect(w.store.calls).not.toContain('startR1Invitation');
  });

  it('1: an inactive type, r1 off in ASHBY_PARTNER_PRODUCTS, or off for the connection', async () => {
    expect((await start(startBody({ type: TYPE_A_OFF }))).body).toEqual(msg('type_unavailable'));
    w.env.products.clear();
    expect((await start()).body).toEqual(msg('type_unavailable'));
    w.env.products.add('r1');
    w.store.connections.get(CONN_A)!.products = [];
    expect((await start()).body).toEqual(msg('type_unavailable'));
    expect(w.store.calls).not.toContain('startR1Invitation');
  });

  it('1 before 2: a foreign type with an archived application reports the type', async () => {
    expect((await start(startBody({ type: TYPE_B, status: 'Archived' }))).body).toEqual(msg('type_unavailable'));
  });

  it.each(['Archived', 'Hired', 'Lead'])('2: application status %s is "not active"', async (status) => {
    const res = await start(startBody({ status }));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'The application is not active.' });
    expect(w.store.calls).not.toContain('startR1Invitation');
  });

  it('2 before 3: an archived application the custom integration owns reports "not active"', async () => {
    w.store.customLinks.add(APP_1);
    expect((await start(startBody({ status: 'Archived' }))).body).toEqual(msg('application_not_active'));
  });

  it('3: an application the custom integration owns (any link row, the home org\'s too)', async () => {
    w.store.customLinks.add(APP_1);
    const res = await start();
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'This candidate is already being screened by the existing integration.' });
    w.store.customLinks.clear();
    homeApplicant(1);
    expect((await start()).body).toEqual(msg('custom_integration_owns'));
    nothingWritten();
  });

  it('3: an application id that is not UUID-shaped cannot be booked on /book', async () => {
    const res = await start(startBody({ application: 'app-example-0001' }));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'This application cannot be invited to HIKU.' });
    nothingWritten();
  });

  it('3 before 5: the custom integration check wins over a full day', async () => {
    w.store.connections.get(CONN_A)!.dailyStartCap = 1;
    await start(startBody({ application: appId(99) }));
    w.store.customLinks.add(APP_1);
    expect((await start()).body).toEqual(msg('custom_integration_owns'));
  });

  it('4: an identical request within 10 minutes replays (200, same id, one candidate, one outbox row, one job)', async () => {
    const first = await start();
    w.clock.now += 9 * 60_000;
    const again = await start();
    expect(again.status).toBe(200);
    expect(again.body.results.assessment_id).toBe(first.body.results.assessment_id);
    expect(w.store.candidates.size).toBe(1);
    expect(w.store.outbox).toHaveLength(1);
    expect(w.store.jobs).toHaveLength(1);
    expect(w.store.logs.at(-1)).toMatchObject({ outcome: 'replayed' });
  });

  it('4: a different request for the same application and type is 409, writing nothing more', async () => {
    await start();
    const res = await start(startBody({ jobName: 'Another job title' }));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'This candidate already has this assessment in progress.' });
    expect(w.store.candidates.size).toBe(1);
    expect(w.store.outbox).toHaveLength(1);
  });

  it('4: the same request after 10 minutes is 409, not a replay', async () => {
    await start();
    w.clock.now += 11 * 60_000;
    expect((await start()).status).toBe(409);
  });

  it('4: after a cancel, the same application may start again (a new invitation and mail)', async () => {
    const first = await start();
    await cancel(first.body.results.assessment_id);
    const again = await start();
    expect(again.status).toBe(200);
    expect(again.body.results.assessment_id).not.toBe(first.body.results.assessment_id);
    expect(w.store.outbox).toHaveLength(2);
  });

  it('4 before 5: a replay is answered even when the day is full', async () => {
    w.store.connections.get(CONN_A)!.dailyStartCap = 1;
    const first = await start();
    expect((await start()).body.results.assessment_id).toBe(first.body.results.assessment_id);
  });

  it('4: an unused invitation past its deadline no longer blocks: the old row is settled invite_expired', async () => {
    const first = (await start()).body.results.assessment_id;
    w.clock.now += 169 * 3600_000;
    const again = await start();
    expect(again.status).toBe(200);
    expect(again.body.results.assessment_id).not.toBe(first);
    expect(w.store.assessments.get(first)).toMatchObject({ state: 'cancelled', cancelCode: 'invite_expired' });
  });

  it('4: an invitation whose booking\'s round completed is settled completed; a live booking keeps the 409', async () => {
    const first = (await start()).body.results.assessment_id;
    const a = w.store.assessments.get(first)!;
    const { roundId } = w.store.addBooking(a.candidateId, APP_1, { createdAtMs: NOW_MS + 60_000 });
    w.clock.now += 11 * 60_000;
    expect((await start()).status).toBe(409);
    w.store.rounds.get(roundId)!.status = 'completed';
    w.store.bookings[0]!.status = 'completed';
    // the finished row is settled, and the person rule then answers: one R1 per person
    expect((await start()).body).toEqual(msg('r1_completed'));
    expect(w.store.assessments.get(first)).toMatchObject({ state: 'completed', cancelCode: null });
  });

  it('5: the daily cap counts starts per IST day and resets at midnight IST', async () => {
    w.store.connections.get(CONN_A)!.dailyStartCap = 2;
    expect((await start(startBody({ application: appId(11) }))).status).toBe(200);
    expect((await start(startBody({ application: appId(12) }))).status).toBe(200);
    const full = await start(startBody({ application: appId(13) }));
    expect(full.status).toBe(422);
    expect(full.body).toEqual({ message: 'Daily limit reached; it resets at midnight IST.' });
    w.clock.now = Date.parse('2026-12-08T18:29:00.000Z');
    expect((await start(startBody({ application: appId(13) }))).status).toBe(422);
    w.clock.now = Date.parse('2026-12-08T18:30:00.000Z');
    expect((await start(startBody({ application: appId(13) }))).status).toBe(200);
  });

  it('5: two concurrent starts with one start left: exactly one succeeds', async () => {
    w.store.connections.get(CONN_A)!.dailyStartCap = 1;
    const [x, y] = await Promise.all([
      start(startBody({ application: appId(21) })),
      start(startBody({ application: appId(22) })),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 422]);
    expect(w.store.assessments.size).toBe(1);
    expect(w.store.outbox).toHaveLength(1);
  });

  it('5 before 6: a full day is reported before R1 being switched off', async () => {
    w.store.connections.get(CONN_A)!.dailyStartCap = 1;
    await start(startBody({ application: appId(31) }));
    w.r1.enabled = false;
    expect((await start(startBody({ application: appId(32) }))).body).toEqual(msg('daily_cap_reached'));
  });

  const LIVE_MSG = { message: 'Too many interviews are waiting for this account. Cancel one or wait for one to finish.' };

  it('5b: at most max_live_assessments open invitations per connection (default 5)', async () => {
    for (let i = 1; i <= 5; i += 1) {
      expect((await start(startBody({ application: appId(40 + i), candidate: `cand-live-${i}` }))).status).toBe(200);
    }
    const full = await start(startBody({ application: appId(46), candidate: 'cand-live-6' }));
    expect(full.status).toBe(422);
    expect(full.body).toEqual(LIVE_MSG);
    expect((await start(startBody({ type: TYPE_B, application: appId(46) }), w.keyB)).status).toBe(200);
  });

  it('5b: an invitation past its deadline frees its place; a booked one still counts', async () => {
    w.store.connections.get(CONN_A)!.maxLive = 2;
    const a = (await start(startBody({ application: appId(51), candidate: 'cand-l1' }))).body.results.assessment_id;
    await start(startBody({ application: appId(52), candidate: 'cand-l2' }));
    expect((await start(startBody({ application: appId(53), candidate: 'cand-l3' }))).body).toEqual(LIVE_MSG);
    w.store.addBooking(w.store.assessments.get(a)!.candidateId, appId(51), { createdAtMs: NOW_MS + 1000 });
    w.clock.now += 169 * 3600_000;
    // the unbooked one expired (frees a place); the booked one is still open
    expect((await start(startBody({ application: appId(53), candidate: 'cand-l3' }))).status).toBe(200);
    expect((await start(startBody({ application: appId(54), candidate: 'cand-l4' }))).body).toEqual(LIVE_MSG);
  });

  it('5 before 5b, and 5b before 6', async () => {
    const conn = w.store.connections.get(CONN_A)!;
    conn.dailyStartCap = 1;
    conn.maxLive = 1;
    await start(startBody({ application: appId(61) }));
    expect((await start(startBody({ application: appId(62) }))).body).toEqual(msg('daily_cap_reached'));
    conn.dailyStartCap = 20;
    w.r1.enabled = false;
    expect((await start(startBody({ application: appId(62) }))).body).toEqual(LIVE_MSG);
  });

  it('6: R1_ENABLED off reads as paused, nothing written', async () => {
    w.r1.enabled = false;
    const res = await start();
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'AI interviews are paused. Please try again later.' });
    nothingWritten();
  });

  it('R5: no India attestation is needed on /book', async () => {
    expect((await start()).status).toBe(200);
  });

  it('one R1 per person: a live booking on another application of the same Ashby candidate -> already_scheduled', async () => {
    const first = (await start()).body.results.assessment_id;
    w.store.addBooking(w.store.assessments.get(first)!.candidateId, APP_1, { createdAtMs: NOW_MS + 1000 });
    const res = await start(startBody({ application: appId(2) }));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'This candidate already has a HIKU interview booked.' });
  });

  it('one R1 per person: a completed mock call on another application -> r1_completed', async () => {
    const first = (await start()).body.results.assessment_id;
    w.store.addBooking(w.store.assessments.get(first)!.candidateId, APP_1, {
      createdAtMs: NOW_MS + 1000, bookingStatus: 'completed', roundStatus: 'completed', attemptsCounted: 1,
    });
    const res = await start(startBody({ application: appId(2) }));
    expect(res.body).toEqual({ message: 'This candidate has already done the HIKU mock call.' });
  });

  it('a suppressed address -> email_suppressed, nothing written', async () => {
    w.store.suppressed.add(partnerEmailHmac('asha.example@example.com', w.mail.key!)!);
    const res = await start();
    expect(res.body).toEqual({ message: 'Invitations to this candidate\'s email address are blocked because an earlier one bounced or was reported. Please contact HIKU support.' });
    nothingWritten();
  });

  it('the same application and address reuse the candidate; another address gets a new one', async () => {
    const first = (await start()).body.results.assessment_id;
    await cancel(first);
    const again = (await start()).body.results.assessment_id;
    expect(w.store.assessments.get(again)!.candidateId).toBe(w.store.assessments.get(first)!.candidateId);
    await cancel(again);
    const other = (await start(startBody({ email: 'asha.other@example.com' }))).body.results.assessment_id;
    expect(w.store.assessments.get(other)!.candidateId).not.toBe(w.store.assessments.get(first)!.candidateId);
  });
});

describe('assessment.start: every answer of the start function', () => {
  it.each(START_INVITATION_REFUSALS.filter((c) => c !== 'already_assessing'))('%s -> 422 with its own message, recorded as the code', async (code) => {
    w.store.startR1Invitation = async () => ({ status: code });
    const res = await start();
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: START_REFUSAL_MESSAGES[code as keyof typeof START_REFUSAL_MESSAGES] });
    expect(w.store.logs.at(-1)).toMatchObject({ outcome: code, httpStatus: 422 });
  });

  it('already_assessing is the only 409', async () => {
    w.store.startR1Invitation = async () => ({ status: 'already_assessing' });
    expect((await start()).status).toBe(409);
  });

  it('an answer the API does not know, or a malformed id, is start_failed', async () => {
    w.store.startR1Invitation = async () => ({ status: 'unexpected' });
    expect((await start()).body).toEqual({ message: 'This mock call interview could not be started. Please contact support.' });
    w.store.startR1Invitation = async () => ({ status: 'ok', assessmentId: 'nope', candidateId: 'c', origin: 'partner', outboxId: 'o', inviteExpiresAt: 'x', inviteMailBy: 'hiku' });
    const res = await start();
    expect(res.status).toBe(422);
    expect(w.store.logs.at(-1)!.outcome).toBe('start_failed');
  });

  it('a privacy hold reads exactly like any other hold: one generic message, no reason', () => {
    expect(START_REFUSAL_MESSAGES.dsar_hold).toBe(START_REFUSAL_MESSAGES.candidate_ineligible);
    expect(START_REFUSAL_MESSAGES.dsar_hold).toBe('This candidate cannot be invited right now.');
    expect(START_REFUSAL_MESSAGES.dsar_hold).not.toMatch(/privacy|erase|dsar|request|data|hold/i);
  });

  it('every SQL refusal has a message; none says role-play or uses an em dash', () => {
    for (const code of START_INVITATION_REFUSALS.filter((c) => c !== 'already_assessing')) {
      expect(START_REFUSAL_MESSAGES[code as keyof typeof START_REFUSAL_MESSAGES], code).toBeTruthy();
    }
    for (const text of Object.values(START_REFUSAL_MESSAGES)) {
      expect(text).not.toMatch(/role-?play/i);
      expect(text).not.toContain('—');
    }
  });

  it('a database failure in the start is a closed 500', async () => {
    w.store.failing.add('startR1Invitation');
    const res = await start();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, errors: ['internal_error'], errorInfo: { code: 'internal_error' } });
    expect(JSON.stringify(res.body)).not.toContain('fake_db_down');
  });
});

describe('assessment.start: the browser start is retired (ruling R6)', () => {
  it('a start calls only the /book start function', async () => {
    await start();
    expect(w.store.calls).toContain('startR1Invitation');
    expect(w.store.calls.filter((c) => /^startR1$|browser/i.test(c))).toEqual([]);
    expect('startR1' in w.store).toBe(false);
  });

  it('no source under the partner module calls the browser start, and delivery.ts is gone', () => {
    const dir = new URL('../integrations/ashby-partner/', import.meta.url);
    expect(existsSync(new URL('delivery.ts', dir))).toBe(false);
    for (const f of ['routes.ts', 'store.ts', 'products/r1.ts', 'products/r1-book.ts']) {
      const src = readFileSync(new URL(f, dir), 'utf8');
      expect(src, f).not.toMatch(/rpc\('partner_start_r1_assessment'/);
      expect(src, f).not.toMatch(/startR1PartnerAssessment|PartnerInviteDelivery|generateInviteToken|candidate\/r1#/);
    }
  });
});

describe('assessment.start: secrets never leave', () => {
  it('the invitation token, the link and the address appear in no response, header, log line or request-log row', async () => {
    const address = ['zelda.invented', 'hiku-s3.example.org'].join('@');
    const inviteId = '6a00b000-0000-4000-8000-0000000000e7';
    w.inviteIds.push(inviteId);
    w.mail.previous = Buffer.alloc(32, 6);
    const responses = [
      await start(startBody({ email: address.toUpperCase() })),
      await start(startBody({ email: address.toUpperCase() })),
      await start(startBody({ email: address, jobName: 'Other' })),
    ];
    const id = responses[0]!.body.results.assessment_id;
    responses.push(await cancel(id), await cancel(id));
    w.mail.enabled = false;
    responses.push(await start(startBody({ application: appId(2), email: address })));
    expect(w.store.startArgs[0]!.inviteEmail).toBe(address);
    const token = mintPartnerInviteToken(inviteId, 1, w.mail.key!)!;
    const link = partnerInviteLink('https://hiku.example.com', token);
    const hmacs = w.store.startArgs[0]!.suppressionHmacs;
    const seen = JSON.stringify([responses.map((r) => [r.status, r.body, r.headers, r.text]), w.lines, w.store.logs]);
    for (const secret of [address, address.toUpperCase(), 'zelda', 'ZELDA', 'hiku-s3', inviteId, token, link, '#i=', '/book', ...hmacs]) {
      expect(seen, secret).not.toContain(secret);
    }
  });
});

// ── Body size ──────────────────────────────────────────────────────────────

describe('request body limit (32 kB)', () => {
  it('an authenticated body over 32 kB is 413 payload_too_large', async () => {
    const res = await start({ ...startBody(), pad: 'x'.repeat(33 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ success: false, errors: ['payload_too_large'], errorInfo: { code: 'payload_too_large' } });
    expect(w.store.calls).not.toContain('startR1Invitation');
  });

  it('a body just under 32 kB is parsed', async () => {
    const res = await start({ ...startBody(), pad: 'x'.repeat(31 * 1024) });
    expect(res.status).toBe(200);
  });

  it('an unauthenticated oversized body is a 401: the body is never read before the key check', async () => {
    const res = await post('assessment.start', null, { pad: 'x'.repeat(40 * 1024) });
    expect(res.status).toBe(401);
  });
});


// ── assessment.cancel (slice S3: through the view) ──────────────────────────

describe('assessment.cancel', () => {
  const CANCELLED = (id: string) => ({
    success: true,
    results: {
      assessment_id: id,
      update_request: {
        assessment_id: id,
        timestamp: NOW_MS,
        cancelled_reason: { identifier: 'cancelled_reason', label: 'Cancelled', type: 'string', value: 'Cancelled in Ashby' },
      },
    },
  });
  const started = async () => (await start()).body.results.assessment_id as string;
  const book = (id: string, o: { roundStatus?: string; bookingStatus?: string } = {}) => {
    const a = w.store.assessments.get(id)!;
    return w.store.addBooking(a.candidateId, a.applicationId, { createdAtMs: NOW_MS + 60_000, ...o });
  };

  it('before booking: closes the invitation (cancelled_in_ashby), touches no round, reads through the view', async () => {
    const id = await started();
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(CANCELLED(id));
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'cancelled', cancelCode: 'cancelled_in_ashby' });
    expect(w.store.calls).toContain('readAssessmentView');
    expect(w.store.calls).not.toContain('findAssessment');
    expect(w.store.calls).not.toContain('cancelRound');
    expect(w.store.logs.at(-1)).toMatchObject({ endpoint: 'assessment.cancel', outcome: 'cancelled', httpStatus: 200 });
  });

  it('with a live round: cancels the booking\'s round (and so its Meet booking), then settles; the stored round id was never needed', async () => {
    const id = await started();
    const { roundId, bookingId } = book(id);
    expect(w.store.assessments.get(id)!.roundId).toBeNull();
    const res = await cancel(id);
    expect(res.body).toEqual(CANCELLED(id));
    expect(w.store.rounds.get(roundId)!.status).toBe('cancelled');
    expect(w.store.bookings.find((b) => b.id === bookingId)!.status).toBe('cancelled');
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'cancelled', cancelCode: 'cancelled_in_ashby' });
  });

  it('a running interview (in_progress) is cancelled too', async () => {
    const id = await started();
    const { roundId } = book(id, { roundStatus: 'in_progress', bookingStatus: 'in_call' });
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
    expect(w.store.rounds.get(roundId)!.status).toBe('cancelled');
  });

  it('after completion: success without a cancel, recorded as completed', async () => {
    const id = await started();
    book(id, { roundStatus: 'completed', bookingStatus: 'completed' });
    const res = await cancel(id);
    expect(res.body).toEqual({ success: true, results: { assessment_id: id } });
    expect(w.store.assessments.get(id)!.state).toBe('completed');
    expect(w.store.calls).not.toContain('cancelRound');
    expect(w.store.logs.at(-1)!.outcome).toBe('finished');
  });

  it('a booking whose round expired: answered as cancelled, recorded with round_expired', async () => {
    const id = await started();
    book(id, { roundStatus: 'expired', bookingStatus: 'cancelled' });
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'cancelled', cancelCode: 'round_expired' });
  });

  it('twice: the second answers the same and touches nothing', async () => {
    const id = await started();
    book(id);
    await cancel(id);
    const before = w.store.calls.filter((c) => c === 'cancelRound' || c === 'settleAssessment').length;
    const again = await cancel(id);
    expect(again.body).toEqual(CANCELLED(id));
    expect(w.store.calls.filter((c) => c === 'cancelRound' || c === 'settleAssessment').length).toBe(before);
  });

  it('an expired invitation answers cancelled and touches no later plain /book booking (R8)', async () => {
    const id = await started();
    w.store.assessments.get(id)!.state = 'cancelled';
    w.store.assessments.get(id)!.cancelCode = 'invite_expired';
    const { roundId } = book(id);
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
    expect(w.store.rounds.get(roundId)!.status).toBe('invited');
    expect(w.store.calls).not.toContain('cancelRound');
  });

  it('a booking that lands while the invitation is being closed is cancelled too', async () => {
    const id = await started();
    const late: { value: { roundId: string } | null } = { value: null };
    w.store.afterSettle = (assessmentId) => {
      if (assessmentId === id && !late.value) late.value = book(id);
    };
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
    expect(late.value).not.toBeNull();
    expect(w.store.rounds.get(late.value!.roundId)!.status).toBe('cancelled');
    expect(w.store.assessments.get(id)).toMatchObject({ state: 'cancelled', cancelCode: 'cancelled_in_ashby' });
  });

  it('the home connection: before booking and with a live round', async () => {
    homeApplicant(1);
    homeApplicant(2);
    const a = (await startHome()).body.results.assessment_id;
    expect((await cancel(a, w.keyH)).body).toEqual(CANCELLED(a));
    const b = (await startHome(homeBody(2))).body.results.assessment_id;
    const { roundId } = book(b);
    expect((await cancel(b, w.keyH)).body).toEqual(CANCELLED(b));
    expect(w.store.rounds.get(roundId)!.status).toBe('cancelled');
  });

  it('another connection\'s assessment reads exactly like an unknown one, and is untouched', async () => {
    const id = await started();
    const { roundId } = book(id);
    const foreign = await cancel(id, w.keyB);
    const unknown = await cancel('6a000000-0000-4000-8000-0000000000dd', w.keyB);
    const home = await cancel(id, w.keyH);
    expect(foreign.status).toBe(200);
    expect(foreign.body).toEqual({ success: false, errors: ['not_found'], errorInfo: { code: 'not_found' } });
    expect(unknown.body).toEqual(foreign.body);
    expect(home.body).toEqual(foreign.body);
    expect(w.store.assessments.get(id)!.state).toBe('active');
    expect(w.store.rounds.get(roundId)!.status).toBe('invited');
    expect(w.store.calls).not.toContain('cancelRound');
  });

  it('a malformed body is a 200 invalid_input envelope', async () => {
    const res = await post('assessment.cancel', basicUser(w.keyA), { assessment_id: 'nope' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: false, errors: ['invalid_input'], errorInfo: { code: 'invalid_input' } });
  });

  it('a version conflict is retried once with the fresh version', async () => {
    const id = await started();
    book(id);
    w.store.cancelAnswers = ['version_conflict'];
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
    expect(w.store.calls.filter((c) => c === 'cancelRound')).toHaveLength(2);
  });

  it('a conflict that persists is a 200 conflict envelope and leaves the assessment live', async () => {
    const id = await started();
    book(id);
    w.store.cancelAnswers = ['version_conflict', 'version_conflict'];
    const res = await cancel(id);
    expect(res.body).toEqual({ success: false, errors: ['conflict'], errorInfo: { code: 'conflict' } });
    expect(w.store.assessments.get(id)!.state).toBe('active');
  });

  it('still cancels while R1, r1 in ASHBY_PARTNER_PRODUCTS and the mail are switched off', async () => {
    const id = await started();
    w.r1.enabled = false;
    w.env.products.clear();
    w.mail.enabled = false;
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
  });

  it('a part A browser row keeps part A\'s cancel through its stored round', async () => {
    const id = await started();
    const a = w.store.assessments.get(id)!;
    const roundId = '6a00c000-0000-4000-8000-000000000001';
    w.store.rounds.set(roundId, { id: roundId, candidateId: a.candidateId, status: 'invited', version: 1, attemptsCounted: 0, expiresAtMs: NOW_MS + 3 * 86_400_000 });
    Object.assign(a, { channel: 'browser', roundId });
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
    expect(w.store.rounds.get(roundId)!.status).toBe('cancelled');
    expect(w.store.calls).toContain('findAssessment');
  });

  it('a database failure is a closed 500', async () => {
    w.store.failing.add('readAssessmentView');
    const res = await cancel('6a000000-0000-4000-8000-0000000000dd');
    expect(res.status).toBe(500);
    expect(res.body.errorInfo).toEqual({ code: 'internal_error' });
  });
});

describe('logging', () => {
  it('log lines carry the endpoint, a closed outcome and the status only', async () => {
    await start();
    await cancel('6a000000-0000-4000-8000-0000000000dd');
    const parsed = w.lines.map((l) => JSON.parse(l));
    for (const line of parsed) {
      expect(Object.keys(line).sort()).toEqual(
        expect.arrayContaining(['component', 'event', 'level', 'timestamp']),
      );
      for (const key of Object.keys(line)) {
        expect(['timestamp', 'level', 'component', 'event', 'correlationId', 'schema', 'error_category', 'http_status']).toContain(key);
      }
    }
    expect(parsed.map((l) => [l.schema, l.error_category, l.http_status])).toEqual([
      ['assessment.start', 'started', 200],
      ['assessment.cancel', 'not_found', 200],
    ]);
    const all = JSON.stringify([w.lines, w.store.logs]);
    for (const secret of ['asha', 'Asha', 'example.com', 'cand-example', APP_1, w.keyA]) {
      expect(all).not.toContain(secret);
    }
    expect(w.store.logs.every((e) => e.connectionId === CONN_A)).toBe(true);
    expect(CONN_B).not.toBe(CONN_A);
    expect(CONN_H).not.toBe(CONN_A);
  });
});
