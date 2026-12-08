/**
 * M042 part A: the Ashby partner API routes (integrations/ashby-partner/routes.ts) on a
 * bare Express app with the in-memory store (support/ashby-partner-fake-store.ts).
 *
 * Proves: dark is a 404 with zero store calls for every route and any body; the auth
 * matrix (both Basic shapes, wrong secret, unknown key id, revoked key, suspended and
 * revoked connection, malformed headers, the per-IP failure bucket before any lookup,
 * the per-key bucket, last_used_at throttling); tenant scoping (list, start, cancel);
 * every start guard in order with its exact message; replay versus 409; each
 * r1_send_round refusal mapped and leaving nothing behind; the daily cap under two
 * concurrent starts; cancel (happy, idempotent, foreign, unknown, finished, version
 * conflict); the 32 kB body limit; and that the join token appears in no response,
 * log line, request-log row or stored row except as its SHA-256 digest.
 *
 * The SQL of the start (0165) executes only in CI: app/supabase/tests/ashby_partner_assert.sql.
 */
import { createHash } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryRateLimitStore, setRateLimitStore } from '../lib/rate-limit.js';
import { START_REFUSAL_MESSAGES } from '../integrations/ashby-partner/errors.js';
import {
  CONN_A,
  CONN_B,
  MOUNT,
  NOW_MS,
  TYPE_A,
  TYPE_A_OFF,
  TYPE_B,
  TYPE_NAME,
  WEB_ORIGIN,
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

// ── assessment.start ───────────────────────────────────────────────────────

const msg = (code: keyof typeof START_REFUSAL_MESSAGES) => ({ message: START_REFUSAL_MESSAGES[code] });

describe('assessment.start', () => {
  it('starts: 200 with the assessment id and the inline Invited update, nothing else', async () => {
    const res = await start();
    expect(res.status).toBe(200);
    const id = res.body.results.assessment_id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).toEqual({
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
    const stored = w.store.assessments.get(id)!;
    expect(stored).toMatchObject({ connectionId: CONN_A, typeId: TYPE_A, applicationId: 'app-example-0001', state: 'active' });
    const candidate = w.store.candidates.get(stored.candidateId)!;
    expect(candidate).toMatchObject({ name: 'Asha Example', email: 'asha.example@example.com', atsSource: 'ashby_partner', atsExternalId: 'cand-example-0001', status: 'new' });
    expect(w.store.logs.at(-1)).toMatchObject({ connectionId: CONN_A, endpoint: 'assessment.start', outcome: 'started', httpStatus: 200 });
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

  it('the join token is handed only to the delivery port, and is stored only as its digest', async () => {
    const res = await start();
    expect(w.delivered).toHaveLength(1);
    const url = w.delivered[0]!.joinUrl;
    expect(url.startsWith(`${WEB_ORIGIN}/candidate/r1#`)).toBe(true);
    const token = url.split('#')[1]!;
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    const digest = createHash('sha256').update(token).digest('hex');
    expect(w.store.startArgs[0]!.linkTokenDigest).toBe(digest);
    const round = w.store.rounds.get(w.store.assessments.get(res.body.results.assessment_id)!.roundId!)!;
    expect(round.linkTokenDigest).toBe(digest);
    const everywhere = JSON.stringify([
      res.body, res.headers, w.lines, w.store.logs, w.store.startArgs, [...w.store.candidates.values()],
      [...w.store.assessments.values()], [...w.store.rounds.values()],
    ]);
    expect(everywhere).not.toContain(token);
    expect(everywhere).not.toContain('/candidate/r1');
  });

  it('a failing delivery does not change the answer and logs a closed code only', async () => {
    w.delivery.fail = true;
    const res = await start();
    expect(res.status).toBe(200);
    expect(w.lines.join('\n')).toContain('delivery_failed');
    expect(w.lines.join('\n')).not.toContain('fixture delivery down');
  });

  describe('validation', () => {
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
      expect(w.store.calls).not.toContain('startR1');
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

  describe('guards, in order', () => {
    it('1: another connection\'s type reads exactly like a type that does not exist', async () => {
      const foreign = await start(startBody({ type: TYPE_B }));
      const missing = await start(startBody({ type: '6a000000-0000-4000-8000-0000000000ee' }));
      expect(foreign.status).toBe(422);
      expect(foreign.body).toEqual(msg('type_unavailable'));
      expect(missing.body).toEqual(foreign.body);
      expect(w.store.calls).not.toContain('startR1');
    });

    it('1: an inactive type, r1 off in ASHBY_PARTNER_PRODUCTS, or off for the connection', async () => {
      expect((await start(startBody({ type: TYPE_A_OFF }))).body).toEqual(msg('type_unavailable'));
      w.env.products.clear();
      expect((await start()).body).toEqual(msg('type_unavailable'));
      w.env.products.add('r1');
      w.store.connections.get(CONN_A)!.products = [];
      expect((await start()).body).toEqual(msg('type_unavailable'));
      expect(w.store.calls).not.toContain('startR1');
    });

    it('1 before 2: a foreign type with an archived application reports the type', async () => {
      expect((await start(startBody({ type: TYPE_B, status: 'Archived' }))).body).toEqual(msg('type_unavailable'));
    });

    it.each(['Archived', 'Hired', 'Lead'])('2: application status %s is "not active"', async (status) => {
      const res = await start(startBody({ status }));
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message: 'The application is not active.' });
      expect(w.store.calls).not.toContain('startR1');
    });

    it('2 before 3: an archived application the custom integration owns reports "not active"', async () => {
      w.store.customLinks.add('app-example-0001');
      expect((await start(startBody({ status: 'Archived' }))).body).toEqual(msg('application_not_active'));
    });

    it('3: an application the custom integration owns', async () => {
      w.store.customLinks.add('app-example-0001');
      const res = await start();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message: 'This candidate is already being screened by the existing integration.' });
      expect(w.store.candidates.size).toBe(0);
    });

    it('3 before 5: the custom integration check wins over a full day', async () => {
      w.store.customLinks.add('app-example-0001');
      w.store.connections.get(CONN_A)!.dailyStartCap = 1;
      await start(startBody({ application: 'app-example-0099' }));
      expect((await start()).body).toEqual(msg('custom_integration_owns'));
    });

    it('4: an identical request within 10 minutes replays the first answer (200, same id, one candidate)', async () => {
      const first = await start();
      w.clock.now += 9 * 60_000;
      const again = await start();
      expect(again.status).toBe(200);
      expect(again.body.results.assessment_id).toBe(first.body.results.assessment_id);
      expect(w.store.candidates.size).toBe(1);
      expect(w.delivered).toHaveLength(1);
      expect(w.store.logs.at(-1)).toMatchObject({ outcome: 'replayed' });
    });

    it('4: a different request for the same application and type is 409', async () => {
      await start();
      const res = await start(startBody({ jobName: 'Another job title' }));
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'This candidate already has this assessment in progress.' });
      expect(w.store.candidates.size).toBe(1);
    });

    it('4: the same request after 10 minutes is 409, not a replay', async () => {
      await start();
      w.clock.now += 11 * 60_000;
      expect((await start()).status).toBe(409);
    });

    it('4: after a cancel, the same application may start again', async () => {
      const first = await start();
      await cancel(first.body.results.assessment_id);
      const again = await start();
      expect(again.status).toBe(200);
      expect(again.body.results.assessment_id).not.toBe(first.body.results.assessment_id);
    });

    it('4 before 5: a replay is answered even when the day is full', async () => {
      w.store.connections.get(CONN_A)!.dailyStartCap = 1;
      const first = await start();
      expect((await start()).body.results.assessment_id).toBe(first.body.results.assessment_id);
    });

    it('5: the daily cap counts starts per IST day and resets at midnight IST', async () => {
      w.store.connections.get(CONN_A)!.dailyStartCap = 2;
      expect((await start(startBody({ application: 'a1' }))).status).toBe(200);
      expect((await start(startBody({ application: 'a2' }))).status).toBe(200);
      const full = await start(startBody({ application: 'a3' }));
      expect(full.status).toBe(422);
      expect(full.body).toEqual({ message: 'Daily limit reached; it resets at midnight IST.' });
      // 2026-12-08 23:59 IST is still the same day; 00:00 IST is the next.
      w.clock.now = Date.parse('2026-12-08T18:29:00.000Z');
      expect((await start(startBody({ application: 'a3' }))).status).toBe(422);
      w.clock.now = Date.parse('2026-12-08T18:30:00.000Z');
      expect((await start(startBody({ application: 'a3' }))).status).toBe(200);
    });

    it('5: two concurrent starts with one start left: exactly one succeeds', async () => {
      w.store.connections.get(CONN_A)!.dailyStartCap = 1;
      const [x, y] = await Promise.all([
        start(startBody({ application: 'race-1' })),
        start(startBody({ application: 'race-2' })),
      ]);
      expect([x.status, y.status].sort()).toEqual([200, 422]);
      expect(w.store.assessments.size).toBe(1);
      expect(w.store.candidates.size).toBe(1);
    });

    it('5 before 6: a full day is reported before R1 being switched off', async () => {
      w.store.connections.get(CONN_A)!.dailyStartCap = 1;
      await start(startBody({ application: 'a1' }));
      w.r1.enabled = false;
      expect((await start(startBody({ application: 'a2' }))).body).toEqual(msg('daily_cap_reached'));
    });

    const roundOf = (id: string) => w.store.rounds.get(w.store.assessments.get(id)!.roundId!)!;
    const LIVE_MSG = { message: 'Too many interviews are waiting for this account. Cancel one or wait for one to finish.' };

    it('5b: at most max_live_assessments waiting or running interviews per connection (default 5)', async () => {
      for (let i = 1; i <= 5; i += 1) expect((await start(startBody({ application: `live-${i}` }))).status).toBe(200);
      const full = await start(startBody({ application: 'live-6' }));
      expect(full.status).toBe(422);
      expect(full.body).toEqual(LIVE_MSG);
      expect(w.store.candidates.size).toBe(5);
      // Another connection has its own count.
      expect((await start(startBody({ type: TYPE_B, application: 'live-6' }), w.keyB)).status).toBe(200);
    });

    it('5b: a round that finished, expired or was cancelled no longer counts; an in-progress one does', async () => {
      w.store.connections.get(CONN_A)!.maxLive = 2;
      const a = (await start(startBody({ application: 'l1' }))).body.results.assessment_id;
      const b = (await start(startBody({ application: 'l2' }))).body.results.assessment_id;
      roundOf(b).status = 'in_progress';
      expect((await start(startBody({ application: 'l3' }))).body).toEqual(LIVE_MSG);
      roundOf(a).status = 'expired';
      expect((await start(startBody({ application: 'l3' }))).status).toBe(200);
      expect((await start(startBody({ application: 'l4' }))).body).toEqual(LIVE_MSG);
      await cancel(b);
      expect((await start(startBody({ application: 'l4' }))).status).toBe(200);
    });

    it('5 before 5b, and 5b before 6', async () => {
      const conn = w.store.connections.get(CONN_A)!;
      conn.dailyStartCap = 1;
      conn.maxLive = 1;
      await start(startBody({ application: 'o1' }));
      expect((await start(startBody({ application: 'o2' }))).body).toEqual(msg('daily_cap_reached'));
      conn.dailyStartCap = 20;
      w.r1.enabled = false;
      expect((await start(startBody({ application: 'o2' }))).body).toEqual(LIVE_MSG);
    });

    it.each([
      ['expired', 'cancelled', 'round_expired'],
      ['cancelled', 'cancelled', 'round_cancelled'],
      ['completed', 'completed', null],
    ])('4: a %s round no longer blocks: the old row is settled and the same start is a new assessment', async (roundStatus, state, code) => {
      const first = (await start()).body.results.assessment_id;
      roundOf(first).status = roundStatus;
      const again = await start();
      expect(again.status).toBe(200);
      expect(again.body.results.assessment_id).not.toBe(first);
      expect(w.store.assessments.get(first)).toMatchObject({ state, cancelCode: code });
      expect(w.store.candidates.size).toBe(2);
    });

    it('4: a round still invited or in progress keeps the replay and the 409', async () => {
      const first = (await start()).body.results.assessment_id;
      roundOf(first).status = 'in_progress';
      expect((await start()).body.results.assessment_id).toBe(first);
      expect((await start(startBody({ jobName: 'Other' }))).status).toBe(409);
      expect(w.store.assessments.get(first)!.state).toBe('active');
    });

    it('6: R1_ENABLED off reads as paused', async () => {
      w.r1.enabled = false;
      const res = await start();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message: 'AI interviews are paused. Please try again later.' });
      expect(w.store.candidates.size).toBe(0);
    });

    it('6: no India attestation on the connection refuses every R1 start', async () => {
      w.store.connections.get(CONN_A)!.indiaAttested = false;
      const res = await start();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message: 'AI interviews are not enabled for candidates outside India on this account.' });
      expect(w.store.candidates.size).toBe(0);
      expect(w.delivered).toHaveLength(0);
    });
  });

  describe('7: r1_send_round refusals leave nothing behind', () => {
    it.each([
      ['disabled', 'AI interviews are paused. Please try again later.'],
      ['paused', 'AI interviews are paused. Please try again later.'],
      ['capacity_exhausted', 'Interview capacity is full right now. Please try again in a few hours.'],
      ['phone_engagement_active', 'This candidate has an AI phone screening in progress.'],
      ['phone_assessment_pending', 'This candidate has an AI phone screening in progress.'],
      ['role_not_configured', 'This mock call interview could not be started. Please contact support.'],
      ['invalid_request', 'This mock call interview could not be started. Please contact support.'],
      ['candidate_ineligible', 'This mock call interview could not be started. Please contact support.'],
      ['round_active', 'This mock call interview could not be started. Please contact support.'],
      ['something_new', 'This mock call interview could not be started. Please contact support.'],
    ])('%s -> 422 "%s"', async (code, message) => {
      w.store.r1SendRound = () => code;
      const res = await start();
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message });
      expect(w.store.candidates.size).toBe(0);
      expect(w.store.assessments.size).toBe(0);
      expect(w.delivered).toHaveLength(0);
      expect(w.store.logs.at(-1)!.outcome).toBe(code === 'something_new' || ['role_not_configured', 'invalid_request', 'candidate_ineligible', 'round_active'].includes(code) ? 'start_failed' : code);
    });
  });

  it('a database failure in the start is a closed 500', async () => {
    w.store.failing.add('startR1');
    const res = await start();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, errors: ['internal_error'], errorInfo: { code: 'internal_error' } });
    expect(JSON.stringify(res.body)).not.toContain('fake_db_down');
  });

  it('no user-visible message says role-play or uses an em dash', () => {
    for (const text of Object.values(START_REFUSAL_MESSAGES)) {
      expect(text).not.toMatch(/role-?play/i);
      expect(text).not.toContain('—');
    }
  });
});

// ── Body size ──────────────────────────────────────────────────────────────

describe('request body limit (32 kB)', () => {
  it('an authenticated body over 32 kB is 413 payload_too_large', async () => {
    const res = await start({ ...startBody(), pad: 'x'.repeat(33 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ success: false, errors: ['payload_too_large'], errorInfo: { code: 'payload_too_large' } });
    expect(w.store.calls).not.toContain('startR1');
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

// ── assessment.cancel ──────────────────────────────────────────────────────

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

  it('cancels the round through r1_transition_round and answers with cancelled_reason', async () => {
    const id = (await start()).body.results.assessment_id;
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(CANCELLED(id));
    const a = w.store.assessments.get(id)!;
    expect(a).toMatchObject({ state: 'cancelled', cancelCode: 'cancelled_in_ashby' });
    expect(w.store.rounds.get(a.roundId!)!.status).toBe('cancelled');
  });

  it('is idempotent: a second cancel answers the same, without touching the round again', async () => {
    const id = (await start()).body.results.assessment_id;
    await cancel(id);
    const before = w.store.calls.filter((c) => c === 'cancelRound').length;
    const again = await cancel(id);
    expect(again.body).toEqual(CANCELLED(id));
    expect(w.store.calls.filter((c) => c === 'cancelRound').length).toBe(before);
  });

  it('another connection\'s assessment reads exactly like an unknown one', async () => {
    const id = (await start()).body.results.assessment_id;
    const foreign = await cancel(id, w.keyB);
    const unknown = await cancel('6a000000-0000-4000-8000-0000000000dd', w.keyB);
    expect(foreign.status).toBe(200);
    expect(foreign.body).toEqual({ success: false, errors: ['not_found'], errorInfo: { code: 'not_found' } });
    expect(unknown.body).toEqual(foreign.body);
    expect(w.store.assessments.get(id)!.state).toBe('active');
    expect(w.store.calls).not.toContain('cancelRound');
  });

  it('a malformed body is a 200 invalid_input envelope', async () => {
    const res = await post('assessment.cancel', basicUser(w.keyA), { assessment_id: 'nope' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: false, errors: ['invalid_input'], errorInfo: { code: 'invalid_input' } });
  });

  it('a round that already completed: success without a cancel, recorded as completed', async () => {
    const id = (await start()).body.results.assessment_id;
    const a = w.store.assessments.get(id)!;
    w.store.rounds.get(a.roundId!)!.status = 'completed';
    const res = await cancel(id);
    expect(res.body).toEqual({ success: true, results: { assessment_id: id } });
    expect(a.state).toBe('completed');
    expect(w.store.calls).not.toContain('cancelRound');
  });

  it('a round that expired: answered as cancelled, recorded with round_expired', async () => {
    const id = (await start()).body.results.assessment_id;
    const a = w.store.assessments.get(id)!;
    w.store.rounds.get(a.roundId!)!.status = 'expired';
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
    expect(a).toMatchObject({ state: 'cancelled', cancelCode: 'round_expired' });
  });

  it('a version conflict is retried once with the fresh version', async () => {
    const id = (await start()).body.results.assessment_id;
    w.store.cancelAnswers = ['version_conflict'];
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
    expect(w.store.calls.filter((c) => c === 'cancelRound')).toHaveLength(2);
  });

  it('a conflict that persists is a 200 conflict envelope and leaves the assessment live', async () => {
    const id = (await start()).body.results.assessment_id;
    w.store.cancelAnswers = ['version_conflict', 'version_conflict'];
    const res = await cancel(id);
    expect(res.body).toEqual({ success: false, errors: ['conflict'], errorInfo: { code: 'conflict' } });
    expect(w.store.assessments.get(id)!.state).toBe('active');
  });

  it('still cancels while R1 is switched off and r1 is off in ASHBY_PARTNER_PRODUCTS', async () => {
    const id = (await start()).body.results.assessment_id;
    w.r1.enabled = false;
    w.env.products.clear();
    expect((await cancel(id)).body).toEqual(CANCELLED(id));
  });

  it('a database failure is a closed 500', async () => {
    w.store.failing.add('findAssessment');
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
    for (const secret of ['asha', 'Asha', 'example.com', 'cand-example', 'app-example', w.keyA]) {
      expect(all).not.toContain(secret);
    }
    expect(w.store.logs.every((e) => e.connectionId === CONN_A)).toBe(true);
    expect(CONN_B).not.toBe(CONN_A);
  });
});
